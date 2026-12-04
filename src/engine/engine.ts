// 事务与锁模拟器 —— 纯 TypeScript 状态机（无 React / 无 DOM 依赖）。
//
// 设计要点：
// - 所有状态为可序列化纯数据；applyAction 是唯一状态迁移入口，UI 与重放共用。
// - 单步只执行当前 PC 上的一条指令；锁阻塞时 PC 不动，请求进入 FIFO 队列。
// - 锁仅在 COMMIT / ABORT 时释放；提交是同步原子的写集合并。
// - 死锁策略：Wait-For 图检环 + 环上最年轻者确定性受害；
//   wait-die 策略：老事务可等新事务，新事务遇到更老阻挡者立即中止。
// - 重启产生新执行编号，但沿用逻辑事务原始开始戳；旧执行的队列项在释放时
//   按 execId 失效清理，任何唤醒都不会推进新执行。

import { parseScript, safeAdd } from './script';
import {
  analyzeRangeDependencies,
  buildWaitEdges,
  cycleNodes,
  dependencyAnalysis,
  findCycles,
  modesConflict,
  sessionNameOf,
} from './graph';
import {
  computeScanView,
  DEFAULT_BUCKET_WIDTH,
  expandToBuckets,
  intervalsOverlap,
  pointInterval,
  protectIntervals,
  protectionCoversPredicate,
  visibleCell,
} from './range';
import type {
  AdjudicationOutcome,
  CommitRecord,
  ExecStatus,
  Execution,
  ExperimentState,
  Instr,
  Interval,
  LocalVar,
  LockMode,
  PolicyKind,
  ProvenanceEntry,
  RangeGranularity,
  RangeProtection,
  RangeTarget,
  RangeWaitRequest,
  ReadSource,
  ScanResult,
  ScalarCellValue,
  Session,
  StepOutcome,
  TraceEvent,
  TraceKind,
  UserAction,
  WaitEdge,
  WaitRequest,
} from './types';

export const SESSION_COLORS = ['#4f8cff', '#e08a2e', '#3aa76d', '#a05cf0', '#d9576b', '#0ea5b7'];

export interface CreateExperimentInput {
  id: string;
  name: string;
  templateId?: string;
  policy: PolicyKind;
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function emit(
  s: ExperimentState,
  kind: TraceKind,
  message: string,
  extra?: { sessionId?: string; execId?: number; key?: number; data?: unknown },
): TraceEvent {
  const ev: TraceEvent = {
    seq: ++s.seq.event,
    kind,
    message,
    sessionId: extra?.sessionId,
    execId: extra?.execId,
    key: extra?.key,
    data: extra?.data,
  };
  s.trajectory.push(ev);
  return ev;
}

export function findSession(s: ExperimentState, sessionId: string): Session | undefined {
  return s.sessions.find((x) => x.id === sessionId);
}

export function currentExec(s: ExperimentState, session: Session): Execution | undefined {
  if (session.currentExecId == null) return undefined;
  return s.executions[session.currentExecId];
}

function lockOf(s: ExperimentState, key: number, create = false) {
  const k = String(key);
  let lock = s.locks[k];
  if (!lock && create) {
    lock = { key, holders: [], queue: [] };
    s.locks[k] = lock;
  }
  return lock;
}

function holderOf(s: ExperimentState, key: number, execId: number) {
  return lockOf(s, key)?.holders.find((h) => h.execId === execId);
}

function policyLabel(p: PolicyKind): string {
  return p === 'deadlock' ? '等待图检环 + 确定性受害者' : 'Wait-Die（按开始戳）';
}

// ---------------------------------------------------------------------------
// 实验创建
// ---------------------------------------------------------------------------

export function createExperiment(input: CreateExperimentInput): ExperimentState {
  const s: ExperimentState = {
    id: input.id,
    name: input.name,
    templateId: input.templateId,
    policy: input.policy,
    initialTable: { ...input.initialTable },
    keyLabels: { ...input.keyLabels },
    values: { ...input.initialTable },
    provenance: {},
    commits: [],
    commitSeq: 0,
    sessions: [],
    executions: {},
    locks: {},
    rangeLocks: {
      granularity: 'precise',
      bucketWidth: DEFAULT_BUCKET_WIDTH,
      protections: [],
      queue: [],
    },
    scanResults: [],
    trajectory: [],
    actionLog: [],
    seq: { exec: 0, stamp: 0, commit: 0, wait: 0, event: 0, session: 0, scan: 0, range: 0 },
  };
  const tableDesc = Object.entries(s.initialTable)
    .map(([k, v]) => `${s.keyLabels[k] ? `${s.keyLabels[k]}(键${k})` : `键${k}`}=${v}`)
    .join('，');
  emit(
    s,
    'experiment-created',
    `实验「${s.name}」已创建。裁决机制：${policyLabel(s.policy)}。初始表：${tableDesc || '（空表）'}。数据表为虚构的整数键→整数映射，不连接任何真实数据库。`,
    { data: { initialTable: s.initialTable, policy: s.policy } },
  );
  return s;
}

// ---------------------------------------------------------------------------
// 执行（事务）生命周期
// ---------------------------------------------------------------------------

/**
 * 创建一次执行。新执行永远分配新的唯一执行编号；
 * 若属于某逻辑会话的首次执行，分配逻辑事务开始戳，否则沿用 session.startStamp。
 */
function createExecution(s: ExperimentState, session: Session, restartOf: number | null): Execution {
  const execId = ++s.seq.exec;
  let startStamp: number;
  if (session.startStamp == null) {
    startStamp = ++s.seq.stamp;
    session.startStamp = startStamp;
  } else {
    startStamp = session.startStamp; // 重启保留逻辑事务原开始戳
  }
  const exec: Execution = {
    execId,
    sessionId: session.id,
    logicalId: session.logicalId,
    startStamp,
    restartOf,
    script: structuredClone(session.script),
    scriptVersion: session.scriptVersion,
    status: 'ready',
    pc: 0,
    locals: {},
    writeSet: {},
    scanIds: [],
    waitRequestId: null,
    begun: false,
    createdAtEvent: s.seq.event,
    stepsExecuted: 0,
    eventSeqs: [],
  };
  s.executions[execId] = exec;
  session.currentExecId = execId;
  return exec;
}

/** 重新启动已终态（中止/提交）的事务：新执行编号 + 原开始戳 */
function restartAction(s: ExperimentState, sessionId: string): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };
  const old = currentExec(s, session);
  if (!old) {
    return { ok: false, kind: 'noop', sessionId, message: '该会话还没有运行过，请直接点击「单步」从 BEGIN 开始' };
  }
  if (old.status !== 'aborted' && old.status !== 'committed') {
    return {
      ok: false,
      kind: 'error',
      sessionId,
      execId: old.execId,
      message: `执行 #${old.execId} 仍处于 ${old.status} 状态，不能重启；请先中止或等待其结束`,
    };
  }
  const oldId = old.execId;
  const oldStamp = old.startStamp;
  const next = createExecution(s, session, oldId);
  emit(
    s,
    'restart',
    `会话「${session.name}」重新启动：旧执行 #${oldId}（${old.abortReason ? `中止：${old.abortReason}` : '已提交'}）→ 新执行 #${next.execId}。` +
      `按规则保留逻辑事务原始开始戳 t=${oldStamp}（新执行仍为 t=${next.startStamp}）。` +
      `旧执行的等待申请与唤醒令牌已随其中止失效，不会推进新执行 #${next.execId}；新执行从 PC=0 的 BEGIN 重新单步。`,
    { sessionId, execId: next.execId, data: { oldExecId: oldId, newExecId: next.execId, startStamp: next.startStamp } },
  );
  return {
    ok: true,
    kind: 'executed',
    sessionId,
    execId: next.execId,
    message: `已创建新执行 #${next.execId}（沿用开始戳 t=${next.startStamp}），请从 BEGIN 开始单步`,
  };
}

// ---------------------------------------------------------------------------
// 锁管理器
// ---------------------------------------------------------------------------

/**
 * 固定点唤醒：从每个键队列的队首开始按 FIFO 授予。
 * 队首不可授予时该键后续请求一律不处理（不得插队）。
 * 记录锁队首还要通过统一区间兼容判断（范围保护持有者 + 更早的区间队列申请）；
 * 每轮同时泵范围锁全局 FIFO 队列。每次提交/中止释放锁后调用。
 */
export function pumpLocks(s: ExperimentState): void {
  let progressed = true;
  let guard = 0;
  while (progressed && guard++ < 2000) {
    progressed = false;
    const keys = Object.keys(s.locks)
      .map(Number)
      .sort((a, b) => a - b);
    for (const key of keys) {
      const lock = s.locks[String(key)];
      while (lock.queue.length > 0) {
        const q = lock.queue[0];
        const exec = s.executions[q.execId];

        // 失效令牌清理：请求所属执行已终态（旧执行的队列唤醒不得推进任何新执行）
        if (!exec || exec.status === 'aborted' || exec.status === 'committed' || q.status !== 'waiting') {
          lock.queue.shift();
          q.status = 'cancelled';
          emit(
            s,
            'stale-event',
            `清理失效等待申请 #${q.id}（执行 #${q.execId} 已${exec ? exec.status : '不存在'}）：该唤醒不作用于任何当前执行。`,
            { key, execId: q.execId, data: { waitId: q.id } },
          );
          progressed = true;
          continue;
        }

        const localCanGrant = q.isUpgrade
          ? (() => {
              const h = lock.holders.find((x) => x.execId === q.execId);
              return (
                !!h &&
                h.mode === 'S' &&
                lock.holders.every((o) => o.execId === q.execId || !modesConflict(q.mode, o.mode))
              );
            })()
          : lock.holders.every((h) => h.execId === q.execId || !modesConflict(q.mode, h.mode));

        // 统一区间兼容：范围保护的实际区间交叠冲突，或更早的区间队列前序，也会挡住记录队首
        const crossBlocked =
          localCanGrant &&
          dependencyAnalysis(s, q.execId, q.key, q.mode, q.isUpgrade, 0, q.enqueueSeq).some(
            (e) => e.geometry !== undefined,
          );
        const canGrant = localCanGrant && !crossBlocked;

        if (!canGrant) break; // 队首被阻：后面的请求不能插队

        lock.queue.shift();
        q.status = 'granted';
        if (q.isUpgrade) {
          const h = lock.holders.find((x) => x.execId === q.execId)!;
          h.mode = 'X';
          emit(
            s,
            'lock-upgrade-granted',
            `执行 #${q.execId}（${sessionNameOf(s, q.sessionId)}）对键 ${key} 的 S→X 升级获批准：其共享锁期间一直保留，现升级为排他锁。`,
            { sessionId: q.sessionId, execId: q.execId, key, data: { waitId: q.id } },
          );
        } else {
          lock.holders.push({ execId: q.execId, sessionId: q.sessionId, mode: q.mode });
          emit(
            s,
            'wait-granted',
            `FIFO 唤醒：队列申请 #${q.id}（执行 #${q.execId}，${q.mode} 锁，键 ${key}，申请序 ${q.enqueueSeq}）获得授予，阻塞指令仍停在 PC=${q.atPc}，下一步单步继续执行该指令。`,
            { sessionId: q.sessionId, execId: q.execId, key, data: { waitId: q.id, atPc: q.atPc } },
          );
        }
        exec.waitRequestId = null;
        if (exec.status === 'waiting') exec.status = 'running';
        progressed = true;
      }
    }

    // 范围锁队列（一次 SCAN 多桶是单个申请，全有或全无；内部自行固定点授予）
    if (pumpRangeQueue(s)) progressed = true;
  }
}

/**
 * 泵范围锁 FIFO 队列：按申请序扫描，申请的全部实际区间都无统一阻挡时原子授予
 * （一次性加入一条 RangeProtection，绝不留下“半份扫描保护”）。
 * 不与更早的交叠未决申请抢行；互不相交的申请可在同一轮各自授予。
 */
function pumpRangeQueue(s: ExperimentState): boolean {
  let progressed = false;
  let guard = 0;
  let changed = true;
  while (changed && guard++ < 1000) {
    changed = false;
    const queue = s.rangeLocks.queue;
    for (let i = 0; i < queue.length; i++) {
      const rq = queue[i];
      const exec = s.executions[rq.execId];

      if (!exec || exec.status === 'aborted' || exec.status === 'committed' || rq.status !== 'waiting') {
        queue.splice(i, 1);
        rq.status = 'cancelled';
        emit(
          s,
          'stale-event',
          `清理失效区间等待申请 #${rq.id}（执行 #${rq.execId} 已${exec ? exec.status : '不存在'}）：旧唤醒不作用于任何当前执行。`,
          { execId: rq.execId, key: rq.key, data: { waitId: rq.id, range: true } },
        );
        changed = true;
        progressed = true;
        i -= 1;
        continue;
      }

      const analysis = analyzeRangeDependencies(s, rq);
      rq.edges = analysis;
      if (analysis.length > 0) continue; // 仍有持锁冲突或前序阻挡

      // 完整保护齐备 → 原子授予：整组区间作为一条保护落账
      queue.splice(i, 1);
      rq.status = 'granted';
      const protection: RangeProtection = {
        id: ++s.seq.range,
        execId: rq.execId,
        sessionId: rq.sessionId,
        mode: rq.mode,
        intervals: rq.intervals.map((iv) => ({ ...iv })),
        semanticIntervals: rq.semanticIntervals.map((iv) => ({ ...iv })),
        granularity: rq.granularity,
        bucketWidth: rq.bucketWidth,
        target: rq.target,
        grantedEventSeq: s.seq.event,
      };
      s.rangeLocks.protections.push(protection);
      exec.waitRequestId = null;
      if (exec.status === 'waiting') exec.status = 'running';

      const rangeDesc = rq.target.kind === 'scan'
        ? `SCAN [${rq.target.predicate?.lo}, ${rq.target.predicate?.hi})`
        : `键 ${rq.target.key ?? rq.key} 的 [${rq.key}, ${rq.key + 1})`;
      emit(
        s,
        rq.isUpgrade ? 'lock-upgrade-granted' : 'wait-granted',
        rq.isUpgrade
          ? `FIFO 唤醒：区间升级申请 #${rq.id}（执行 #${rq.execId}，${rangeDesc}）的排他保护已完整授予；其原共享谓词保护按两阶段锁保留到事务结束。阻塞指令仍停在 PC=${rq.atPc}，再单步完成。`
          : `FIFO 唤醒：区间申请 #${rq.id}（执行 #${rq.execId}，${rq.mode}，${rangeDesc}，实际保护 ${rq.intervals
              .map((iv) => `[${iv.lo},${iv.hi})`)
              .join('+')}，申请序 ${rq.enqueueSeq}）已取得覆盖完整谓词的保护；阻塞指令仍停在 PC=${rq.atPc}，再单步计算结果。`,
        { sessionId: rq.sessionId, execId: rq.execId, key: rq.key, data: { waitId: rq.id, range: true, intervals: rq.intervals } },
      );
      changed = true;
      progressed = true;
      break; // 状态已变，从头重扫以保证依赖新鲜与 FIFO
    }
  }
  return progressed;
}

/** 释放某执行在所有记录键上的持锁、其范围保护，并取消它仍在队列中的全部申请 */
function releaseExecLocks(
  s: ExperimentState,
  execId: number,
): { record: { key: number; mode: string }[]; range: string[] } {
  const recordReleased: { key: number; mode: string }[] = [];
  for (const lock of Object.values(s.locks)) {
    lock.holders = lock.holders.filter((h) => {
      if (h.execId === execId) {
        recordReleased.push({ key: lock.key, mode: h.mode });
        return false;
      }
      return true;
    });
    if (lock.queue.some((q) => q.execId === execId && q.status === 'waiting')) {
      lock.queue = lock.queue.filter((q) => {
        if (q.execId === execId && q.status === 'waiting') {
          q.status = 'cancelled';
          emit(
            s,
            'wait-cancelled',
            `执行 #${execId} 已结束，其在键 ${lock.key} 队列中的等待申请 #${q.id} 撤销。`,
            { execId, key: lock.key, data: { waitId: q.id } },
          );
          return false;
        }
        return true;
      });
    }
  }

  // 范围保护：该执行持有的全部区间保护（含一个 SCAN 的多桶整组）立即释放
  const rangeReleased: string[] = [];
  const keptProtections: RangeProtection[] = [];
  for (const p of s.rangeLocks.protections) {
    if (p.execId === execId) {
      const desc =
        p.target.kind === 'scan'
          ? `SCAN[${p.target.predicate?.lo},${p.target.predicate?.hi})`
          : `键${p.target.key ?? p.intervals[0]?.lo ?? '?'}[${p.target.key ?? p.intervals[0]?.lo ?? 0},${(p.target.key ?? p.intervals[0]?.lo ?? 0) + 1})`;
      rangeReleased.push(`${p.mode} ${desc}${p.intervals.length > 1 ? `×${p.intervals.length}桶` : ''}`);
    } else {
      keptProtections.push(p);
    }
  }
  s.rangeLocks.protections = keptProtections;

  // 区间等待队列：撤销该执行所有未决区间申请（多桶申请是一个整体，不会留半份）
  if (s.rangeLocks.queue.some((q) => q.execId === execId && q.status === 'waiting')) {
    s.rangeLocks.queue = s.rangeLocks.queue.filter((q) => {
      if (q.execId === execId && q.status === 'waiting') {
        q.status = 'cancelled';
        emit(
          s,
          'wait-cancelled',
          `执行 #${execId} 已结束，其区间等待申请 #${q.id}（${q.target.kind}，实际保护 ${q.intervals
            .map((iv) => `[${iv.lo},${iv.hi})`)
            .join('+')}）整体撤销；未获完整保护的扫描不会产出结果。`,
          { execId, key: q.key, data: { waitId: q.id, range: true } },
        );
        return false;
      }
      return true;
    });
  }

  return { record: recordReleased, range: rangeReleased };
}

interface LockAttempt {
  outcome: 'granted' | 'queued';
  request?: WaitRequest;
  /** wait-die 裁决中本申请的请求者被判定立即中止 */
  died?: boolean;
  adjudication?: AdjudicationOutcome;
}

/**
 * 申请锁。可立即授予则直接加持有者（或升级）；否则入 FIFO 队列并做依赖分析。
 * wait-die 策略下，入队后立即按开始戳裁决是否当场中止请求者。
 */
function requestLock(
  s: ExperimentState,
  exec: Execution,
  key: number,
  mode: 'S' | 'X',
  isUpgrade: boolean,
  instrIndex: number,
): LockAttempt {
  const lock = lockOf(s, key, true)!;
  const queueIndex = lock.queue.length;
  const analysis = dependencyAnalysis(s, exec.execId, key, mode, isUpgrade, queueIndex);

  if (analysis.length === 0) {
    if (isUpgrade) {
      const h = lock.holders.find((x) => x.execId === exec.execId);
      if (h) {
        h.mode = 'X';
      } else {
        lock.holders.push({ execId: exec.execId, sessionId: exec.sessionId, mode: 'X' });
      }
      emit(
        s,
        'lock-upgrade-granted',
        `执行 #${exec.execId} 对键 ${key} 的 S→X 升级立即获批准（无其他持有者、队列无前置申请），本事务共享锁保留至升级完成。`,
        { sessionId: exec.sessionId, execId: exec.execId, key },
      );
    } else {
      lock.holders.push({ execId: exec.execId, sessionId: exec.sessionId, mode });
      emit(
        s,
        'lock-granted',
        `执行 #${exec.execId} 对键 ${key} 的 ${mode} 锁立即授予（${mode === 'S' ? '共享锁可与其他 S 共存' : '排他锁独占'}）。`,
        { sessionId: exec.sessionId, execId: exec.execId, key },
      );
    }
    return { outcome: 'granted' };
  }

  const req: WaitRequest = {
    id: ++s.seq.wait,
    execId: exec.execId,
    sessionId: exec.sessionId,
    key,
    mode,
    isUpgrade,
    atPc: instrIndex,
    enqueueSeq: s.seq.wait,
    status: 'waiting',
    edges: analysis,
  };
  lock.queue.push(req);
  exec.waitRequestId = req.id;
  exec.status = 'waiting';
  exec.blockedPc = instrIndex;

  const depText = analysis.map((e) => `#${e.toExecId}（${e.reason === 'holder-conflict' ? '持锁冲突' : '队列在前'}）`).join('、');
  emit(
    s,
    'wait-enqueue',
    `执行 #${exec.execId}（${sessionNameOf(s, exec.sessionId)}）的${isUpgrade ? ' S→X 升级' : ` ${mode} 锁`}申请在键 ${key} 上被阻塞，进入等待队列 #${req.id}（申请序 ${req.enqueueSeq}，PC 停在第 ${instrIndex + 1} 条指令，不越过）。全部依赖：${depText}。`,
    { sessionId: exec.sessionId, execId: exec.execId, key, data: { requestId: req.id, edges: analysis } },
  );

  if (s.policy === 'wait-die') {
    const decision = waitDieDecision(s, req, analysis);
    if (decision) {
      // 新事务遇到更老阻挡者：立即中止请求者（提前回退，避免等待成环）
      const abortOutcome = abortExecInPlace(s, exec.sessionId, {
        reason: `wait-die 中止：执行 #${exec.execId} 开始戳 t=${exec.startStamp} 为较新事务，其依赖的更老阻挡者 #${decision.blockerExecId}（t=${decision.blockerStamp}）存在，按规则新事务立即死亡回退`,
        kind: 'victim',
        adjudication: decision.outcome,
      });
      void abortOutcome;
      return { outcome: 'queued', request: req, died: true, adjudication: decision.outcome };
    }
  }
  return { outcome: 'queued', request: req };
}

// ---------------------------------------------------------------------------
// 范围（谓词）锁申请：SCAN 的 S 谓词保护与 INSERT/DELETE/PUT 点键的 X 区间保护
// ---------------------------------------------------------------------------

interface RangeLockAttempt {
  outcome: 'granted' | 'queued';
  request?: RangeWaitRequest;
  /** wait-die 裁决中本申请的请求者被判定立即中止 */
  died?: boolean;
  adjudication?: AdjudicationOutcome;
}

interface RangeLockRequestParams {
  mode: LockMode;
  /** 原始语义区间（SCAN=[l,r)；点指令=[k,k+1)） */
  semantic: Interval;
  granularity: RangeGranularity;
  bucketWidth: number;
  target: RangeTarget;
  instrIndex: number;
  /** 同事务已持重叠 S 保护而申请 X：按范围升级处理（保留原谓词 S 保护） */
  isUpgrade?: boolean;
}

/**
 * 申请范围保护。实际区间按粒度扩张（精确 / 固定宽度桶）；
 * 依赖分析使用统一兼容判断（记录锁 + 范围保护 + 双方 FIFO 前序）。
 * 无可阻挡者时一次性授予整组区间；否则把“整组区间”作为单个申请入全局 FIFO 队列，
 * 等待期间不持有任何部分保护，因此不会出现半份可见扫描。
 */
function requestRangeLock(s: ExperimentState, exec: Execution, p: RangeLockRequestParams): RangeLockAttempt {
  const actual = protectIntervals(p.semantic, p.granularity, p.bucketWidth);
  const nextSeq = s.seq.wait + 1;
  const analysis = analyzeRangeDependencies(s, {
    execId: exec.execId,
    mode: p.mode,
    isUpgrade: !!p.isUpgrade,
    intervals: actual.intervals,
    semanticIntervals: [{ ...p.semantic }],
    enqueueSeq: nextSeq,
    key: p.semantic.lo,
  });

  if (analysis.length === 0) {
    const protection: RangeProtection = {
      id: ++s.seq.range,
      execId: exec.execId,
      sessionId: exec.sessionId,
      mode: p.mode,
      intervals: actual.intervals.map((iv) => ({ ...iv })),
      semanticIntervals: [{ ...p.semantic }],
      granularity: p.granularity,
      bucketWidth: p.bucketWidth,
      target: p.target,
      grantedEventSeq: s.seq.event,
    };
    s.rangeLocks.protections.push(protection);
    emit(
      s,
      p.isUpgrade ? 'lock-upgrade-granted' : 'lock-granted',
      p.isUpgrade
        ? `执行 #${exec.execId}（${sessionNameOf(s, exec.sessionId)}）的范围升级立即获准：其原共享谓词保护继续保留，新增 ${p.mode} 区间保护 ${actual.intervals
            .map((iv) => `[${iv.lo},${iv.hi})`)
            .join('+')}（同事务可重入/升级，不自我冲突）。`
        : `执行 #${exec.execId}（${sessionNameOf(s, exec.sessionId)}）取得 ${p.mode} 范围保护：原谓词 [${p.semantic.lo},${p.semantic.hi}) → 实际保护 ${actual.intervals
            .map((iv) => `[${iv.lo},${iv.hi})`)
            .join('+')}（${p.granularity === 'bucket' ? `宽 ${p.bucketWidth} 桶扩张` : '精确半开区间'}），立即授予。`,
      {
        sessionId: exec.sessionId,
        execId: exec.execId,
        key: p.semantic.lo,
        data: { range: true, intervals: actual.intervals, semantic: p.semantic, upgrade: !!p.isUpgrade },
      },
    );
    return { outcome: 'granted' };
  }

  const req: RangeWaitRequest = {
    id: ++s.seq.wait,
    execId: exec.execId,
    sessionId: exec.sessionId,
    key: p.semantic.lo,
    mode: p.mode,
    isUpgrade: !!p.isUpgrade,
    intervals: actual.intervals.map((iv) => ({ ...iv })),
    semanticIntervals: [{ ...p.semantic }],
    granularity: p.granularity,
    bucketWidth: p.bucketWidth,
    target: p.target,
    atPc: p.instrIndex,
    enqueueSeq: s.seq.wait,
    status: 'waiting',
    edges: analysis,
  };
  s.rangeLocks.queue.push(req);
  exec.waitRequestId = req.id;
  exec.status = 'waiting';
  exec.blockedPc = p.instrIndex;

  const realCount = analysis.filter((e) => e.scope === 'real').length;
  const extraCount = analysis.filter((e) => e.scope === 'extra').length;
  const depText = analysis
    .map((e) => `#${e.toExecId}（${e.reason === 'holder-conflict' ? '持锁冲突' : '队列在前'}${e.scope === 'extra' ? '·粗桶额外' : e.scope === 'real' ? '·语义真正' : ''}）`)
    .join('、');
  emit(
    s,
    'wait-enqueue',
    `执行 #${exec.execId}（${sessionNameOf(s, exec.sessionId)}）的${p.isUpgrade ? '范围升级' : ` ${p.mode} 范围`}申请被阻塞，进入区间等待队列 #${req.id}（申请序 ${req.enqueueSeq}，PC 停在第 ${p.instrIndex + 1} 条）。` +
      `原谓词/语义区间 [${p.semantic.lo},${p.semantic.hi})，实际申请保护 ${req.intervals.map((iv) => `[${iv.lo},${iv.hi})`).join('+')}。` +
      `全部阻挡：${depText || '无'}；其中真正语义冲突 ${realCount} 条、粗桶碰撞额外阻挡 ${extraCount} 条。未取得完整保护前不计算/返回扫描结果。`,
    {
      sessionId: exec.sessionId,
      execId: exec.execId,
      key: req.key,
      data: { requestId: req.id, range: true, edges: analysis, realCount, extraCount },
    },
  );

  if (s.policy === 'wait-die') {
    const decision = waitDieDecision(s, req, analysis);
    if (decision) {
      const abortOutcome = abortExecInPlace(s, exec.sessionId, {
        reason: `wait-die 中止：执行 #${exec.execId} 开始戳 t=${exec.startStamp} 为较新事务，其依赖的更老阻挡者 #${decision.blockerExecId}（t=${decision.blockerStamp}）存在，按规则新事务立即死亡回退`,
        kind: 'victim',
        adjudication: decision.outcome,
      });
      void abortOutcome;
      return { outcome: 'queued', request: req, died: true, adjudication: decision.outcome };
    }
  }
  return { outcome: 'queued', request: req };
}

/** 查找某执行在指定指令下标上已授予的范围保护（阻塞唤醒后续跑 / 失败后原地重试） */
function findOwnedRangeProtection(s: ExperimentState, execId: number, instrIndex: number): RangeProtection | undefined {
  return s.rangeLocks.protections.find((p) => p.execId === execId && p.target.instrIndex === instrIndex);
}

// ---------------------------------------------------------------------------
// 裁决：Wait-Die
// ---------------------------------------------------------------------------

interface WaitDieDecision {
  blockerExecId: number;
  blockerStamp: number;
  outcome: AdjudicationOutcome;
}

type AgeCheckableRequest = Pick<WaitRequest, 'id' | 'execId' | 'key' | 'edges'> & {
  ageCheck?: WaitRequest['ageCheck'];
};

function waitDieDecision(s: ExperimentState, req: AgeCheckableRequest, edges: WaitEdge[]): WaitDieDecision | null {
  const requester = s.executions[req.execId];
  const requesterStamp = requester.startStamp;
  const blockers = edges
    .map((e) => {
      const b = s.executions[e.toExecId];
      return b ? { execId: b.execId, stamp: b.startStamp, edge: e } : null;
    })
    .filter((x): x is { execId: number; stamp: number; edge: WaitEdge } => !!x);

  const older = blockers.filter((b) => b.stamp < requesterStamp);
  // 记录年龄比较（无论是否允许等待）
  const oldest = blockers.length ? [...blockers].sort((a, b) => a.stamp - b.stamp)[0] : null;
  req.ageCheck = {
    requesterStamp,
    blockerStamp: oldest?.stamp ?? requesterStamp,
    blockerExecId: oldest?.execId ?? -1,
    allowedToWait: older.length === 0,
    note:
      older.length === 0
        ? `请求者 t=${requesterStamp} 不晚于所有阻挡者（最老阻挡者 t=${oldest?.stamp ?? '-'}）：老事务可以等待新事务，申请保留在队列。`
        : `请求者 t=${requesterStamp} 比阻挡者 #${older[0].execId}（t=${older[0].stamp}）更年轻：Wait-Die 规则下新事务立即中止（die），老事务继续持有锁。`,
  };
  emit(
    s,
    'waitdie-decision',
    `Wait-Die 年龄比较：申请执行 #${req.execId} 的开始戳 t=${requesterStamp}；依赖目标年龄 ${blockers
      .map((b) => `#${b.execId}(t=${b.stamp})`)
      .join('、') || '无'}。${req.ageCheck.note}`,
    { execId: req.execId, key: req.key, data: { ageCheck: req.ageCheck } },
  );

  if (older.length === 0) {
    const outcome: AdjudicationOutcome = {
      mechanism: 'wait-die',
      cycles: [],
      edges: buildWaitEdges(s),
      victimExecIds: [],
      rule: 'Wait-Die：仅按逻辑事务原始开始戳比较；老事务（t 小）可等待新事务，新事务遇到更老阻挡者立即中止。',
      messages: [req.ageCheck.note],
    };
    s.lastAdjudication = outcome;
    return null;
  }

  const victimId = req.execId;
  const outcome: AdjudicationOutcome = {
    mechanism: 'wait-die',
    cycles: [],
    edges: buildWaitEdges(s),
    victimExecIds: [victimId],
    rule: 'Wait-Die：新事务遇到更老阻挡者 → 中止新事务（稳定规则，不允许学员指定谁输）。',
    messages: [req.ageCheck.note],
  };
  s.lastAdjudication = outcome;
  const decisive = [...older].sort((a, b) => a.stamp - b.stamp)[0];
  return { blockerExecId: decisive.execId, blockerStamp: decisive.stamp, outcome };
}

// ---------------------------------------------------------------------------
// 裁决：等待图检环 + 确定性受害者
// ---------------------------------------------------------------------------

function adjudicateDeadlock(s: ExperimentState): AdjudicationOutcome | undefined {
  const messages: string[] = [];
  const allCycles: number[][] = [];
  const victims: number[] = [];
  let guard = 0;

  while (guard++ < 64) {
    const edges = buildWaitEdges(s);
    const cycles = findCycles(edges);
    if (cycles.length === 0) break;
    allCycles.push(...cycles);

    const nodes = cycleNodes(cycles);
    // 稳定裁决：环上开始戳最大（最年轻）者为受害者；同戳取执行编号最大者。
    // 不读取任何“学员指定”，也不硬编码事务编号。
    const victimId = [...nodes].sort((a, b) => {
      const ea = s.executions[a];
      const eb = s.executions[b];
      if (ea.startStamp !== eb.startStamp) return eb.startStamp - ea.startStamp;
      return b - a;
    })[0];
    const victimExec = s.executions[victimId];
    const nodeDesc = nodes
      .map((id) => {
        const e = s.executions[id];
        return `#${id}「${sessionNameOf(s, e.sessionId)}」t=${e.startStamp}`;
      })
      .join('、');
    const cycleDesc = cycles.map((c) => `${c.join(' → ')} → ${c[0]}`).join('；');
    const rule =
      `检环发现等待环（${cycleDesc}）。环上参与事务：${nodeDesc}。` +
      `稳定受害者规则：环上开始戳最大（最年轻）的事务中止，同戳取执行编号最大者 → 选定执行 #${victimId}。`;
    messages.push(rule);
    emit(s, 'cycle-detected', `等待图检环：${cycleDesc}。${rule}`, {
      data: { cycles, edges, victimExecId: victimId },
    });

    const abort = abortExecInPlace(s, victimExec.sessionId, {
      reason: `deadlock-victim（等待环受害者）：${rule}`,
      kind: 'victim',
    });
    victims.push(victimId);
    if (abort.ok === false) messages.push(`受害者中止失败：${abort.message}`);
    // 中止已释放锁并 FIFO 唤醒；继续检查是否还有残余环（多环级联裁决）
  }

  if (allCycles.length === 0) return undefined;
  const outcome: AdjudicationOutcome = {
    mechanism: 'deadlock',
    cycles: allCycles,
    edges: buildWaitEdges(s),
    victimExecIds: victims,
    rule: '等待图检环：依赖边同时包含持锁冲突与 FIFO 队列前序请求；每个环按“最年轻者受害（同戳取最大执行号）”稳定裁决，中止后释放锁并唤醒队列，直到无环。',
    messages,
  };
  s.lastAdjudication = outcome;
  emit(
    s,
    'info',
    `本轮死锁裁决完成：共检出 ${allCycles.length} 个环，中止受害者执行 ${victims.map((v) => `#${v}`).join('、')}；被中止事务的私有写集全部丢弃，其余等待按 FIFO 继续。`,
    { data: { cycles: allCycles, victims } },
  );
  return outcome;
}

/** 每次单步入队后调用：死锁策略检环；wait-die 已在申请处当场裁决 */
function runAdjudication(s: ExperimentState): AdjudicationOutcome | undefined {
  buildWaitEdges(s);
  if (s.policy === 'deadlock') return adjudicateDeadlock(s);
  return undefined;
}

// ---------------------------------------------------------------------------
// 中止
// ---------------------------------------------------------------------------

interface AbortOptions {
  reason: string;
  kind: 'script-abort' | 'manual' | 'victim';
  adjudication?: AdjudicationOutcome;
}

function summarizeWork(exec: Execution): { instructions: number; reads: string[]; writes: string[] } {
  const reads = Object.values(exec.locals).map((v) => {
    const val =
      v.value.kind === 'int'
        ? String(v.value.value)
        : v.value.kind === 'missing'
          ? '缺失'
          : `SCAN#${v.value.scanId}集合`;
    return `${v.name}=${val}`;
  });
  const writes = Object.values(exec.writeSet).map((w) =>
    w.op === 'delete' ? `键${w.key}→删除墓碑` : `键${w.key}→${w.value}${w.op === 'insert' ? '(插入)' : ''}`,
  );
  return { instructions: exec.stepsExecuted, reads, writes };
}

function abortExecInPlace(s: ExperimentState, sessionId: string, opts: AbortOptions): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };
  const exec = currentExec(s, session);
  if (!exec) return { ok: false, kind: 'noop', sessionId, message: '该会话没有运行中的执行' };
  if (exec.status === 'committed' || exec.status === 'aborted') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已终态（${exec.status}），不能再次中止` };
  }

  const work = summarizeWork(exec);
  exec.status = 'aborted';
  exec.abortReason = opts.reason;
  exec.finishedEvent = s.seq.event;
  exec.waitRequestId = null;

  const kind: TraceKind = opts.kind === 'victim' ? 'victim-abort' : 'abort';
  emit(
    s,
    kind,
    `执行 #${exec.execId}（会话「${session.name}」，开始戳 t=${exec.startStamp}）被中止（${opts.kind === 'manual' ? '用户主动中止' : opts.kind === 'script-abort' ? '执行脚本 ABORT' : '裁决受害'}）。` +
      `中止前已执行 ${work.instructions} 条指令；局部变量：${work.reads.join('，') || '无'}；私有写集：${work.writes.join('，') || '无'}。` +
      `这些私有写绝不进入已提交表，回退不能改掉别人的已提交值；持有的全部锁立即释放。`,
    {
      sessionId,
      execId: exec.execId,
      data: { reason: opts.reason, work, adjudication: opts.adjudication ?? null },
    },
  );

  const released = releaseExecLocks(s, exec.execId);
  pumpLocks(s);

  const recordDesc = released.record.map((r) => `键${r.key}:${r.mode}`).join('、');
  const rangeDesc = released.range.join('、');
  const allDesc = [recordDesc, rangeDesc].filter(Boolean).join('；');
  const totalCount = released.record.length + released.range.length;
  return {
    ok: true,
    kind: 'aborted',
    sessionId,
    execId: exec.execId,
    reason: opts.reason,
    message: `执行 #${exec.execId} 已中止并释放 ${totalCount} 组保护（${allDesc || '无'}）；区间等待申请已整体撤销、旧唤醒不会泄漏。可在该会话点击「重新启动」以新执行编号重跑（沿用开始戳 t=${exec.startStamp}）。`,
  };
}

function manualAbortAction(s: ExperimentState, sessionId: string): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };
  const exec = currentExec(s, session);
  if (!exec) return { ok: false, kind: 'noop', sessionId, message: '该会话尚未开始执行' };
  if (exec.status === 'committed' || exec.status === 'aborted') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已结束，无需中止` };
  }
  const waitingHint = exec.status === 'waiting' ? '（在等待锁时主动提前回退，可避免继续等待/成环）' : '';
  return abortExecInPlace(s, sessionId, { reason: `manual-user-abort：用户手动中止${waitingHint}`, kind: 'manual' });
}

// ---------------------------------------------------------------------------
// 表达式求值与读值
// ---------------------------------------------------------------------------

type EvalResult = { ok: true; value: number } | { ok: false; message: string };

function evaluateExpr(expr: Instr['expr'], locals: Record<string, LocalVar>): EvalResult {
  if (!expr) return { ok: false, message: 'PUT 指令缺少表达式' };
  if (expr.kind === 'lit') {
    return Number.isSafeInteger(expr.value)
      ? { ok: true, value: expr.value }
      : { ok: false, message: `字面值 ${expr.value} 超出精确安全整数范围` };
  }
  const lv = locals[expr.varName];
  if (!lv) {
    return { ok: false, message: `局部变量 ${expr.varName} 尚未由 GET/SCAN 赋值，不能参与加法` };
  }
  if (lv.value.kind === 'scan') {
    return {
      ok: false,
      message: `变量 ${expr.varName} 是 SCAN 返回的键值集合，不是整数标量，不能参与加法；请用 GET 读取具体键，或在 PUT/INSERT 中改用整数字面量。`,
    };
  }
  if (lv.value.kind === 'missing') {
    return {
      ok: false,
      message: `变量 ${expr.varName} 持有“缺失值”（其所读键在表中不存在）。缺失是独立状态，不能当作 0 参与加法；该写指令被拒绝，请先读取存在的键或改用整数字面量。`,
    };
  }
  const r = safeAdd(lv.value.value, expr.delta);
  if (!r.ok) return { ok: false, message: r.message };
  return { ok: true, value: r.value };
}

function readCommitted(s: ExperimentState, key: number): { value: ScalarCellValue; source: ReadSource } {
  const k = String(key);
  if (Object.prototype.hasOwnProperty.call(s.values, k)) {
    const value = s.values[k] as number;
    const hist = s.provenance[k];
    const last = hist && hist.length > 0 ? hist[hist.length - 1] : undefined;
    const source: ReadSource = last
      ? { kind: 'committed', key, commitSeq: last.commitSeq, execId: last.execId }
      : { kind: 'initial', key };
    return { value: { kind: 'int', value }, source };
  }
  return { value: { kind: 'missing' }, source: { kind: 'missing', key } };
}

// ---------------------------------------------------------------------------
// 单步执行一条指令
// ---------------------------------------------------------------------------

function executedOutcome(sessionId: string, exec: Execution, message: string): StepOutcome {
  return { ok: true, kind: 'executed', sessionId, execId: exec.execId, message };
}

function stepInPlace(s: ExperimentState, sessionId: string): StepOutcome {
  const session = findSession(s, sessionId);
  if (!session) return { ok: false, kind: 'error', sessionId, message: `会话 ${sessionId} 不存在` };

  let exec = currentExec(s, session);
  if (!exec) {
    // 首次单步：惰性创建执行（第一条指令通常是 BEGIN）
    exec = createExecution(s, session, null);
  }
  if (exec.status === 'committed') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已提交（commit #${exec.commitSeq}），重复点击单步/提交不会再次提交；如需重跑请点「重新启动」` };
  }
  if (exec.status === 'aborted') {
    return { ok: false, kind: 'noop', sessionId, execId: exec.execId, message: `执行 #${exec.execId} 已中止，不能继续；请点「重新启动」生成新执行编号` };
  }
  if (exec.status === 'waiting') {
    const q = exec.waitRequestId != null ? findRequest(s, exec.waitRequestId) : undefined;
    return {
      ok: false,
      kind: 'error',
      sessionId,
      execId: exec.execId,
      message: `执行 #${exec.execId} 正在等待键 ${q?.key ?? '?'} 的锁（队列申请 #${exec.waitRequestId}）；阻塞指令不会越过。请推进持锁会话，或对本会话点「主动中止」。`,
    };
  }

  const ins = exec.script[exec.pc];
  if (!ins) {
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: '脚本已全部执行完，但没有 COMMIT/ABORT 收尾' };
  }

  let outcome: StepOutcome = {
    ok: false,
    kind: 'error',
    sessionId,
    message: '未处理的指令',
  };

  switch (ins.kind) {
    case 'BEGIN': {
      exec.begun = true;
      exec.status = 'running';
      exec.instructionError = undefined;
      const ev = emit(
        s,
        'begin',
        `执行 #${exec.execId} 执行 BEGIN：分配唯一执行编号 #${exec.execId}，逻辑事务开始戳 t=${exec.startStamp}${exec.restartOf != null ? `（重启自 #${exec.restartOf}，沿用原戳）` : '（首次）'}；PC 前进到第 ${ins.index + 2} 条指令。`,
        { sessionId, execId: exec.execId },
      );
      exec.eventSeqs.push(ev.seq);
      exec.pc += 1;
      exec.stepsExecuted += 1;
      outcome = executedOutcome(sessionId, exec, `BEGIN 完成：执行 #${exec.execId}，开始戳 t=${exec.startStamp}`);
      break;
    }

    case 'ABORT': {
      outcome = abortExecInPlace(s, sessionId, { reason: 'script-abort：按脚本中的 ABORT 指令结束', kind: 'script-abort' });
      break;
    }

    case 'GET': {
      outcome = handleGet(s, session, exec, ins);
      break;
    }

    case 'SCAN': {
      outcome = handleScan(s, session, exec, ins);
      break;
    }

    case 'INSERT':
    case 'DELETE': {
      outcome = handlePointMutation(s, session, exec, ins);
      break;
    }

    case 'PUT': {
      outcome = handlePut(s, session, exec, ins);
      break;
    }

    case 'COMMIT': {
      outcome = handleCommit(s, session, exec);
      break;
    }
  }

  // 一条指令已完整执行（含被唤醒后补完的阻塞指令）→ 清除阻塞标记
  if (outcome.kind === 'executed' || outcome.kind === 'committed') {
    exec.blockedPc = undefined;
  }

  // 入队可能触发死锁检环（wait-die 已在 requestLock 内当场裁决）。
  // 注意：switch 内的 handleGet/handlePut 会把 exec.status 突变为 waiting/aborted，
  // 而前面的早退守卫让 TS 把 exec.status 窄化为 ready|running；
  // 这里通过带显式返回类型的函数重新读取运行时真实状态。
  const readStatus = (): ExecStatus => exec.status;
  if (readStatus() === 'waiting' && outcome.kind === 'blocked') {
    const adj = runAdjudication(s);
    if (adj && adj.victimExecIds.includes(exec.execId) && readStatus() === 'aborted') {
      return {
        ok: true,
        kind: 'aborted',
        sessionId,
        execId: exec.execId,
        reason: exec.abortReason ?? 'adjudication',
        message: `本次申请触发裁决：执行 #${exec.execId} 被选为受害者并立即回退。${adj.messages.join(' ')}`,
      };
    }
    if (adj && adj.victimExecIds.length > 0) {
      outcome = {
        ...outcome,
        message: `${outcome.message} 裁决已中止受害者执行 ${adj.victimExecIds.map((v) => `#${v}`).join('、')}，相关队列已唤醒。`,
      };
    }
  }

  return outcome;
}

function findRequest(s: ExperimentState, waitId: number): WaitRequest | RangeWaitRequest | undefined {
  for (const lock of Object.values(s.locks)) {
    const q = lock.queue.find((x) => x.id === waitId);
    if (q) return q;
  }
  return s.rangeLocks.queue.find((q) => q.id === waitId);
}

function handleGet(s: ExperimentState, session: Session, exec: Execution, ins: Instr): StepOutcome {
  const key = ins.key!;
  const varName = ins.varName!;
  const sessionId = session.id;

  // 1) 先看本事务私有写集（读自己的写）
  const selfWrite = exec.writeSet[String(key)];
  if (selfWrite) {
    const source: ReadSource = { kind: 'self', key, execId: exec.execId };
    const ev = emit(
      s,
      'get-self',
      `GET 键 ${key} → 变量 ${varName}：键 ${key} 在本事务私有写集中有未提交写入（${selfWrite.value}），直接读自写值 ${selfWrite.value}；不申请锁、不读已提交表。`,
      { sessionId, execId: exec.execId, key, data: { var: varName, value: selfWrite.value } },
    );
    exec.locals[varName] = { name: varName, value: { kind: 'int', value: selfWrite.value }, source, atEvent: ev.seq };
    exec.eventSeqs.push(ev.seq);
    exec.pc += 1;
    exec.stepsExecuted += 1;
    return executedOutcome(sessionId, exec, `GET ${key}→${varName}：读自写 ${selfWrite.value}`);
  }

  // 2) 若已持有该键锁（上一轮阻塞申请刚被 FIFO 授予并唤醒，或重复 GET），直接读
  const held = holderOf(s, key, exec.execId);
  if (!held) {
    const attempt = requestLock(s, exec, key, 'S', false, ins.index);
    if (attempt.outcome === 'queued') {
      if (attempt.died && exec.status === 'aborted') {
        return {
          ok: true,
          kind: 'aborted',
          sessionId,
          execId: exec.execId,
          reason: exec.abortReason ?? 'wait-die',
          message: `GET ${key} 的申请触发 Wait-Die：执行 #${exec.execId} 被中止。`,
        };
      }
      return {
        ok: true,
        kind: 'blocked',
        sessionId,
        execId: exec.execId,
        waitId: attempt.request!.id,
        message: `GET 键 ${key}→${varName} 阻塞：等待键 ${key} 的锁队列（申请 #${attempt.request!.id}），PC 停在该指令；释放后原申请继续。`,
      };
    }
  }

  // 3) 取得共享锁（或已有锁）后读已提交值；不存在则得到独立缺失值
  const read = readCommitted(s, key);
  const source = read.source;
  const ev =
    read.value.kind === 'missing'
      ? emit(
          s,
          'get-missing',
          `GET 键 ${key} → 变量 ${varName}：已提交表中不存在键 ${key}，读到独立的“缺失值”（不是 0）。后续若用该变量做加法，PUT 将被拒绝。`,
          { sessionId, execId: exec.execId, key, data: { var: varName, missing: true } },
        )
      : emit(
          s,
          'get-committed',
          `GET 键 ${key} → 变量 ${varName}：持共享锁读已提交值 ${read.value.value}，来源=${
            source.kind === 'committed'
              ? `提交 #${source.commitSeq}（执行 #${source.execId}）`
              : source.kind === 'initial'
                ? '实验初表（提交 #0）'
                : '?'
          }。`,
          { sessionId, execId: exec.execId, key, data: { var: varName, value: read.value.value, source } },
        );
  exec.locals[varName] = { name: varName, value: read.value, source, atEvent: ev.seq };
  exec.eventSeqs.push(ev.seq);
  exec.instructionError = undefined;
  exec.pc += 1;
  exec.stepsExecuted += 1;
  const shown = read.value.kind === 'int' ? String(read.value.value) : '缺失';
  return executedOutcome(sessionId, exec, `GET ${key}→${varName}：读到 ${shown}（${read.value.kind === 'missing' ? '缺失值' : '已提交值'}）`);
}

// ---------------------------------------------------------------------------
// SCAN：先取得覆盖整个谓词的共享范围保护，再计算结果（空结果也保留谓词保护）
// ---------------------------------------------------------------------------

function handleScan(s: ExperimentState, session: Session, exec: Execution, ins: Instr): StepOutcome {
  const sessionId = session.id;
  const l = ins.l!;
  const r = ins.r!;

  // 1) 保护获取：
  //    a) 阻塞申请被 FIFO 授予后的续跑（按指令下标找到刚授予的保护）；
  //    b) 同事务可重入：本事务已持有覆盖整个谓词的 S/X 范围保护（如第一次 SCAN 后第二次 SCAN），
  //       直接复用，不再申请、也不排在其他事务的等待申请之后——与 GET 命中已持锁同语义。
  let protection = findOwnedRangeProtection(s, exec.execId, ins.index);
  if (!protection) {
    protection = s.rangeLocks.protections.find(
      (p) =>
        p.execId === exec.execId &&
        (p.mode === 'S' || p.mode === 'X') &&
        protectionCoversPredicate(p.intervals, l, r),
    );
  }
  const reused = !!protection && !findOwnedRangeProtection(s, exec.execId, ins.index);
  if (!protection) {
    const granularity: RangeGranularity = s.rangeLocks.granularity;
    const bucketWidth = s.rangeLocks.bucketWidth;
    const semantic: Interval = { lo: l, hi: r };
    const target: RangeTarget = {
      kind: 'scan',
      semantic: { ...semantic },
      predicate: { ...semantic },
      instrIndex: ins.index,
      varName: ins.varName,
    };
    const attempt = requestRangeLock(s, exec, {
      mode: 'S',
      semantic,
      granularity,
      bucketWidth,
      target,
      instrIndex: ins.index,
    });
    if (attempt.outcome === 'queued') {
      if (attempt.died && exec.status === 'aborted') {
        return {
          ok: true,
          kind: 'aborted',
          sessionId,
          execId: exec.execId,
          reason: exec.abortReason ?? 'wait-die',
          message: `SCAN [${l},${r}) 的范围申请触发 Wait-Die：执行 #${exec.execId} 被中止。`,
        };
      }
      return {
        ok: true,
        kind: 'blocked',
        sessionId,
        execId: exec.execId,
        waitId: attempt.request!.id,
        message: `SCAN [${l},${r}) 阻塞：等待覆盖整个谓词的共享范围保护（区间队列申请 #${attempt.request!.id}），PC 停在该指令；未取得完整保护前不计算、不返回结果。`,
      };
    }
    protection = findOwnedRangeProtection(s, exec.execId, ins.index)!;
  }

  // 2) 完整保护在手，按当前可见视图（已提交表 + 本事务私有写/墓碑覆盖）计算升序集合
  const { entries, privateOverlay } = computeScanView(s, exec, l, r);
  const scanId = ++s.seq.scan;
  if (protection.target.scanId == null) protection.target.scanId = scanId;
  const bucketIndexes =
    protection.granularity === 'bucket' ? expandToBuckets({ lo: l, hi: r }, protection.bucketWidth).buckets : [];
  const scan: ScanResult = {
    id: scanId,
    eventSeq: 0,
    execId: exec.execId,
    sessionId,
    instrIndex: ins.index,
    line: ins.line,
    l,
    r,
    varName: ins.varName,
    granularity: protection.granularity,
    bucketWidth: protection.bucketWidth,
    actualIntervals: protection.intervals.map((iv) => ({ ...iv })),
    bucketIndexes,
    entries,
    keys: entries.map((e) => e.key),
    privateOverlay,
    empty: entries.length === 0,
  };

  const protectionDesc =
    protection.granularity === 'bucket'
      ? `宽 ${protection.bucketWidth} 桶扩张后的实际保护 ${scan.actualIntervals.map((iv) => `[${iv.lo},${iv.hi})`).join('+')}`
      : `精确半开区间 [${l},${r})`;
  const ev = emit(
    s,
    'scan-result',
    `SCAN [${l},${r})${ins.varName ? ` → 变量 ${ins.varName}` : ''}：${
      reused ? '复用本事务已持有且覆盖整个谓词的范围保护（同事务可重入，不重复申请、不排队）；' : '先取得覆盖整个谓词的 ' + protection.mode + ' 范围保护（' + protectionDesc + '），'
    }再按键升序计算，得到 ${entries.length} 个键值：${
      entries.map((e) => `${e.key}=${e.value}`).join('，') || '空集'
    }。` +
      (entries.length === 0
        ? ' 结果为空，但谓词保护仍保留到本事务 COMMIT/ABORT；期间任何落入 [l,r) 的 INSERT/DELETE/PUT 都与本次扫描逻辑冲突（端点相接除外）。'
        : ' 扫描结果与谓词保护、本事务私写覆盖已独立留存，可在「范围锁」页签点击本次扫描追溯原范围与私写。'),
    { sessionId, execId: exec.execId, key: l, data: { ...scan, reused } },
  );
  scan.eventSeq = ev.seq;
  s.scanResults.push(scan);
  exec.scanIds.push(scanId);
  exec.eventSeqs.push(ev.seq);

  if (ins.varName) {
    const source: ReadSource = { kind: 'scan', scanId };
    exec.locals[ins.varName] = { name: ins.varName, value: { kind: 'scan', scanId }, source, atEvent: ev.seq };
  }
  exec.instructionError = undefined;
  exec.pc += 1;
  exec.stepsExecuted += 1;
  const shown = entries.length ? `{${entries.map((e) => `${e.key}:${e.value}`).join(', ')}}` : '空集（0 键）';
  return executedOutcome(sessionId, exec, `SCAN [${l},${r}) → ${shown}；共享谓词保护已持有至事务结束`);
}

// ---------------------------------------------------------------------------
// INSERT / DELETE：点键 [k,k+1) 排他范围保护 + 存在性前置条件
// ---------------------------------------------------------------------------

/** 失败指令的统一说明：PC 保持、不静默转换、给出可改脚本后重跑的路径 */
function preconditionFailureMessage(op: 'insert' | 'delete', key: number, instrIndex: number, detail: string): string {
  if (op === 'insert') {
    return (
      `INSERT 失败：${detail} INSERT 只在当前可见键不存在时成功，不会静默当作 PUT/更新，也不会重复插入；` +
      `本指令保持 PC=${instrIndex + 1} 不动，已取得的 [${key},${key + 1}) 排他保护按两阶段锁持有到事务结束。` +
      `可修改脚本生成新实验：若本意是修改已有键，把该行改为「PUT ${key} = …」；若要插入新键，请改用 0..9999 中当前不存在的键。` +
      `然后点「⛔ 主动中止」再点「↻ 重新启动」——当前执行使用启动时的脚本快照，中途编辑不会改变它，重启后的新执行才使用新脚本。`
    );
  }
  return (
    `DELETE 失败：${detail} DELETE 只在当前可见键存在时删除，不会静默空操作，也不会偷偷改成插入/更新；` +
    `本指令保持 PC=${instrIndex + 1} 不动，[${key},${key + 1}) 排他保护仍持有。` +
    `可编辑脚本（换一个存在的键，或改为 INSERT/PUT）后点「⛔ 主动中止」并「↻ 重新启动」使新脚本生效。`
  );
}

function handlePointMutation(s: ExperimentState, session: Session, exec: Execution, ins: Instr): StepOutcome {
  const sessionId = session.id;
  const key = ins.key!;
  const op: 'insert' | 'delete' = ins.kind === 'INSERT' ? 'insert' : 'delete';

  // INSERT 的表达式先求值：缺失参与加法 / 越界在此拒绝，不获取锁、不写私有集、PC 不前进
  let value = 0;
  if (op === 'insert') {
    const evaluated = evaluateExpr(ins.expr!, exec.locals);
    if (!evaluated.ok) {
      exec.instructionError = { instrIndex: ins.index, message: evaluated.message };
      const ev = emit(s, 'expr-rejected', `INSERT 键 ${key} 被拒绝：${evaluated.message}`, {
        sessionId,
        execId: exec.execId,
        key,
        data: { instrIndex: ins.index, expr: ins.expr, error: evaluated.message },
      });
      exec.eventSeqs.push(ev.seq);
      return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: evaluated.message };
    }
    value = evaluated.value;
  }

  // 1) 取得 [k,k+1) 排他范围保护；唤醒续跑或失败原地重试时复用已授予保护
  let protection = findOwnedRangeProtection(s, exec.execId, ins.index);
  if (!protection) {
    const semantic = pointInterval(key);
    const granularity: RangeGranularity = s.rangeLocks.granularity;
    const bucketWidth = s.rangeLocks.bucketWidth;
    // 同事务先 SCAN（持重叠 S 谓词保护）再写该键：识别为范围升级/可重入，原 S 保护保留
    const ownOverlappingS = s.rangeLocks.protections.some(
      (p) =>
        p.execId === exec.execId &&
        p.mode === 'S' &&
        p.intervals.some((iv) => intervalsOverlap(iv, semantic)),
    );
    const target: RangeTarget = { kind: op, semantic: { ...semantic }, key, instrIndex: ins.index };
    const attempt = requestRangeLock(s, exec, {
      mode: 'X',
      semantic,
      granularity,
      bucketWidth,
      target,
      instrIndex: ins.index,
      isUpgrade: ownOverlappingS,
    });
    if (attempt.outcome === 'queued') {
      if (attempt.died && exec.status === 'aborted') {
        return {
          ok: true,
          kind: 'aborted',
          sessionId,
          execId: exec.execId,
          reason: exec.abortReason ?? 'wait-die',
          message: `${op.toUpperCase()} 键 ${key} 的范围申请触发 Wait-Die：执行 #${exec.execId} 被中止。`,
        };
      }
      return {
        ok: true,
        kind: 'blocked',
        sessionId,
        execId: exec.execId,
        waitId: attempt.request!.id,
        message: `${op.toUpperCase()} 键 ${key} 阻塞：申请 [${key},${key + 1}) 排他范围保护时等待区间队列（申请 #${attempt.request!.id}），PC 停在该指令；释放后原申请继续。`,
      };
    }
    protection = findOwnedRangeProtection(s, exec.execId, ins.index)!;
  }

  // 2) 在保护下判定当前可见存在性：私有写集（insert/put/delete 墓碑）先覆盖已提交视图
  const cell = visibleCell(s, exec, key);
  const actualDesc = protection.intervals.map((iv) => `[${iv.lo},${iv.hi})`).join('+');

  if (op === 'insert') {
    if (cell.present) {
      const detail = `键 ${key} 的当前可见值为 ${cell.value}（来源：${
        cell.via === 'private-write' ? '本事务私有写' : cell.via === 'committed' ? '已提交表' : cell.via
      }）；`;
      const message = preconditionFailureMessage('insert', key, ins.index, detail);
      exec.instructionError = { instrIndex: ins.index, message };
      const ev = emit(s, 'instr-rejected', message, {
        sessionId,
        execId: exec.execId,
        key,
        data: { instrIndex: ins.index, op, key, visible: cell, actualIntervals: protection.intervals, guidance: 'edit-script-then-restart' },
      });
      exec.eventSeqs.push(ev.seq);
      return { ok: false, kind: 'error', sessionId, execId: exec.execId, message };
    }

    const ev = emit(
      s,
      'insert-private',
      `INSERT 键 ${key} = ${value}：已取得 [${key},${key + 1}) 排他范围保护（实际保护 ${actualDesc}），且当前可见键不存在；写入本事务私有写集（op=insert）。已提交表暂不改变，其他事务仍看不到该行。`,
      {
        sessionId,
        execId: exec.execId,
        key,
        data: { value, expr: ins.expr, actualIntervals: protection.intervals, previousPrivate: exec.writeSet[String(key)]?.value ?? null },
      },
    );
    exec.writeSet[String(key)] = { key, value, expr: ins.expr, op: 'insert', atEvent: ev.seq };
    exec.eventSeqs.push(ev.seq);
    exec.instructionError = undefined;
    exec.pc += 1;
    exec.stepsExecuted += 1;
    return executedOutcome(sessionId, exec, `INSERT ${key}=${value}：存在性检查通过，已写入私有写集（未提交）`);
  }

  // DELETE：仅当可见键存在
  if (!cell.present) {
    const detail =
      cell.via === 'private-delete'
        ? '本事务此前已删除该键（私有墓碑），'
        : '已提交表与本事务私有写集中都不存在该键，';
    const message = preconditionFailureMessage('delete', key, ins.index, detail);
    exec.instructionError = { instrIndex: ins.index, message };
    const ev = emit(s, 'instr-rejected', message, {
      sessionId,
      execId: exec.execId,
      key,
      data: { instrIndex: ins.index, op, key, visible: cell, actualIntervals: protection.intervals, guidance: 'edit-script-then-restart' },
    });
    exec.eventSeqs.push(ev.seq);
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message };
  }

  const existing = exec.writeSet[String(key)];
  let extraNote = '';
  if (existing && existing.op === 'insert') {
    // 本事务私有插入、从未提交给任何人：删除=撤销该私有条目，净写集为空，不需要墓碑
    delete exec.writeSet[String(key)];
    extraNote = ' 该键是本事务私有 INSERT 且尚未提交，已直接移除私有条目（净效果为空，提交时不会产生删除记录）。';
  } else {
    const ev = emit(
      s,
      'delete-private',
      `DELETE 键 ${key}：已取得 [${key},${key + 1}) 排他范围保护（实际保护 ${actualDesc}），当前可见值 ${cell.value}；写入私有删除墓碑覆盖已提交视图，COMMIT 时才真正从已提交表移除。`,
      {
        sessionId,
        execId: exec.execId,
        key,
        data: { previousVisible: cell.value, via: cell.via, actualIntervals: protection.intervals },
      },
    );
    exec.writeSet[String(key)] = { key, value: 0, op: 'delete', atEvent: ev.seq };
    exec.eventSeqs.push(ev.seq);
    extraNote = '';
  }
  if (extraNote) {
    const ev2 = emit(s, 'delete-private', `DELETE 键 ${key}：${extraNote.trim()}`, {
      sessionId,
      execId: exec.execId,
      key,
      data: { removedPrivateInsert: true },
    });
    exec.eventSeqs.push(ev2.seq);
  }
  exec.instructionError = undefined;
  exec.pc += 1;
  exec.stepsExecuted += 1;
  return executedOutcome(
    sessionId,
    exec,
    existing && existing.op === 'insert' ? `DELETE ${key}：撤销本事务私有插入（净空）` : `DELETE ${key}：已写私有删除墓碑（未提交）`,
  );
}

function handlePut(s: ExperimentState, session: Session, exec: Execution, ins: Instr): StepOutcome {
  const key = ins.key!;
  const sessionId = session.id;
  const expr = ins.expr!;

  // 先求值（缺失参与加法 / 安全整数越界在此拒绝），拒绝时不获取锁、不写私有集、PC 不前进
  const evaluated = evaluateExpr(expr, exec.locals);
  if (!evaluated.ok) {
    exec.instructionError = { instrIndex: ins.index, message: evaluated.message };
    const ev = emit(s, 'expr-rejected', `PUT 键 ${key} 被拒绝：${evaluated.message}`, {
      sessionId,
      execId: exec.execId,
      key,
      data: { instrIndex: ins.index, expr, error: evaluated.message },
    });
    exec.eventSeqs.push(ev.seq);
    return { ok: false, kind: 'error', sessionId, execId: exec.execId, message: evaluated.message };
  }
  const value = evaluated.value;

  const held = holderOf(s, key, exec.execId);
  if (!held) {
    const attempt = requestLock(s, exec, key, 'X', false, ins.index);
    if (attempt.outcome === 'queued') {
      if (attempt.died && exec.status === 'aborted') {
        return {
          ok: true,
          kind: 'aborted',
          sessionId,
          execId: exec.execId,
          reason: exec.abortReason ?? 'wait-die',
          message: `PUT 键 ${key} 的申请触发 Wait-Die：执行 #${exec.execId} 被中止。`,
        };
      }
      return {
        ok: true,
        kind: 'blocked',
        sessionId,
        execId: exec.execId,
        waitId: attempt.request!.id,
        message: `PUT 键 ${key} 阻塞：申请排他锁时等待键 ${key} 队列（申请 #${attempt.request!.id}），PC 停在该指令；释放后原申请继续。`,
      };
    }
  } else if (held.mode === 'S') {
    // 已持共享锁：PUT 需要排他锁 → 升级，保留本事务 S 锁等待其他持有者
    const attempt = requestLock(s, exec, key, 'X', true, ins.index);
    if (attempt.outcome === 'queued') {
      if (attempt.died && exec.status === 'aborted') {
        return {
          ok: true,
          kind: 'aborted',
          sessionId,
          execId: exec.execId,
          reason: exec.abortReason ?? 'wait-die',
          message: `PUT 键 ${key} 的升级申请触发 Wait-Die：执行 #${exec.execId} 被中止。`,
        };
      }
      return {
        ok: true,
        kind: 'blocked',
        sessionId,
        execId: exec.execId,
        waitId: attempt.request!.id,
        message: `PUT 键 ${key} 升级阻塞：本事务保留共享锁，等待其他持有者释放（队列申请 #${attempt.request!.id}），PC 停在该指令。`,
      };
    }
  }

  // 取得排他锁（或原本就持 X）后，仅写私有写集
  const ev = emit(
    s,
    'put-private',
    `PUT 键 ${key} = ${value}：已取得键 ${key} 的排他锁，写入本事务私有写集（覆盖该键旧私有值）；已提交表暂不改变，其他事务仍读旧值。`,
    { sessionId, execId: exec.execId, key, data: { value, expr, previousPrivate: exec.writeSet[String(key)]?.value ?? null } },
  );
  exec.writeSet[String(key)] = { key, value, expr, op: 'put', atEvent: ev.seq };
  exec.eventSeqs.push(ev.seq);
  exec.instructionError = undefined;
  exec.pc += 1;
  exec.stepsExecuted += 1;
  return executedOutcome(sessionId, exec, `PUT ${key}=${value}：已写入私有写集（未提交）`);
}

function handleCommit(s: ExperimentState, session: Session, exec: Execution): StepOutcome {
  const sessionId = session.id;
  const writes = Object.values(exec.writeSet).sort((a, b) => a.key - b.key);

  // 原子提交：在同步状态机内一次性合并全部写集（中途无任何其他单步可插入）
  const commitSeq = ++s.seq.commit;
  s.commitSeq = commitSeq;
  const commitWrites: CommitRecord['writes'] = [];

  for (const w of writes) {
    const k = String(w.key);
    const from = Object.prototype.hasOwnProperty.call(s.values, k) ? (s.values[k] as number) : null;
    const isDelete = w.op === 'delete';
    if (isDelete) {
      // DELETE 墓碑提交：从已提交表移除（键此后为缺失，不等于 0）
      delete s.values[k];
    } else {
      s.values[k] = w.value;
    }
    const entry: ProvenanceEntry = {
      commitSeq,
      execId: exec.execId,
      sessionId,
      value: w.value,
      previous: from,
      eventSeq: 0, // 提交事件序号在下方回填
      deleted: isDelete,
    };
    if (!s.provenance[k]) s.provenance[k] = [];
    s.provenance[k].push(entry);
    commitWrites.push({ key: w.key, from, to: isDelete ? null : w.value, op: w.op ?? 'put' });
  }

  const ev = emit(
    s,
    'commit',
    `执行 #${exec.execId}（会话「${session.name}」，开始戳 t=${exec.startStamp}）执行 COMMIT：原子提交私有写集 ${writes.length} 项 —— ${commitWrites
      .map((w) =>
        w.op === 'delete'
          ? `键${w.key}: ${w.from === null ? '缺失' : w.from} → 删除`
          : `键${w.key}: ${w.from === null ? '缺失' : w.from} → ${w.to}`,
      )
      .join('，') || '（空写集）'}。提交编号 #${commitSeq}；随后释放本事务全部记录锁与范围保护并按 FIFO 唤醒等待者。`,
    { sessionId, execId: exec.execId, data: { commitSeq, writes: commitWrites } },
  );
  for (const k of Object.keys(s.provenance)) {
    const last = s.provenance[k][s.provenance[k].length - 1];
    if (last.commitSeq === commitSeq && last.eventSeq === 0) last.eventSeq = ev.seq;
  }

  const record: CommitRecord = {
    commitSeq,
    execId: exec.execId,
    sessionId,
    startStamp: exec.startStamp,
    eventSeq: ev.seq,
    writes: commitWrites,
  };
  s.commits.push(record);

  exec.status = 'committed';
  exec.commitSeq = commitSeq;
  exec.finishedEvent = ev.seq;
  exec.pc = exec.script.length; // 越过 COMMIT，脚本执行完毕
  exec.waitRequestId = null;
  exec.eventSeqs.push(ev.seq);

  const released = releaseExecLocks(s, exec.execId);
  pumpLocks(s);

  const releasedCount = released.record.length + released.range.length;
  return {
    ok: true,
    kind: 'committed',
    sessionId,
    execId: exec.execId,
    commitSeq,
    message: `COMMIT 成功：提交 #${commitSeq}，${writes.length} 项写入/删除已原子进入已提交表；释放 ${releasedCount} 组记录锁/范围保护并唤醒队列。重复点击提交不会再次生效。`,
  };
}

// ---------------------------------------------------------------------------
// 唯一 Action 入口（UI 与重放共用）
// ---------------------------------------------------------------------------

export function applyAction(prev: ExperimentState, action: UserAction): ExperimentState {
  const s: ExperimentState = structuredClone(prev);
  s.lastOutcome = undefined;

  switch (action.t) {
    case 'create-session': {
      const parsed = parseScript(action.text);
      const session: Session = {
        id: action.id,
        name: action.name,
        scriptText: action.text,
        script: parsed.errors.length === 0 ? parsed.instructions : [],
        scriptVersion: 1,
        logicalId: action.id,
        startStamp: null,
        currentExecId: null,
        createdAt: 0, // 引擎不依赖墙钟；UI 如需展示可自行补充
        color: action.color ?? SESSION_COLORS[s.sessions.length % SESSION_COLORS.length],
      };
      s.sessions.push(session);
      s.seq.session += 1;
      emit(
        s,
        'session-created',
        `创建会话「${session.name}」（id=${session.id}，颜色 ${session.color}），脚本 ${parsed.instructions.length} 条有效指令${parsed.errors.length ? `，${parsed.errors.length} 处语法错误（暂不能运行）` : ''}。`,
        { sessionId: session.id, data: { script: session.script, errors: parsed.errors } },
      );
      if (parsed.errors.length > 0) {
        parsed.errors.forEach((e) => emit(s, 'info', `脚本第 ${e.line} 行错误：${e.message}`, { sessionId: session.id }));
      }
      break;
    }

    case 'rename-session': {
      const session = findSession(s, action.sessionId);
      if (session) session.name = action.name;
      break;
    }

    case 'edit-script': {
      const session = findSession(s, action.sessionId);
      if (!session) break;
      session.scriptText = action.text;
      const parsed = parseScript(action.text);
      if (parsed.errors.length === 0) {
        session.script = parsed.instructions;
        session.scriptVersion += 1;
        const cur = currentExec(s, session);
        emit(
          s,
          'script-edited',
          `脚本已保存为 v${session.scriptVersion}（${parsed.instructions.length} 条指令）。` +
            (cur
              ? `当前执行 #${cur.execId} 仍使用启动时的脚本快照 v${cur.scriptVersion}（PC=${cur.pc}），本次修改不会篡改已运行指令；新脚本只在下次执行（重启/新会话）生效，即“中途改脚本只生成下一实验”。`
              : '该脚本将用于首次单步启动的执行。'),
          { sessionId: session.id, data: { scriptVersion: session.scriptVersion } },
        );
      }
      break;
    }

    case 'set-policy': {
      if (s.policy !== action.policy) {
        s.policy = action.policy;
        emit(
          s,
          'info',
          `裁决策略切换为「${policyLabel(action.policy)}」。该选择只影响之后新产生的阻塞裁决；已存在的状态、队列与轨迹保持不变。`,
          { data: { policy: action.policy } },
        );
      }
      break;
    }

    case 'set-range-mode': {
      const width = Math.max(
        1,
        Math.min(10000, Math.floor(action.bucketWidth ?? s.rangeLocks.bucketWidth) || DEFAULT_BUCKET_WIDTH),
      );
      const granularity: RangeGranularity = action.granularity;
      const changed =
        s.rangeLocks.granularity !== granularity ||
        (granularity === 'bucket' && s.rangeLocks.bucketWidth !== width);
      s.rangeLocks.granularity = granularity;
      s.rangeLocks.bucketWidth = width;
      if (changed) {
        emit(
          s,
          'range-mode-changed',
          `范围保护实现切换为「${granularity === 'precise' ? '精确区间锁（按半开区间交叠）' : `固定宽度桶（桶宽 ${width}，区间对齐到 0）`}」。` +
            `该设置只影响之后新申请的实际保护区间；已授予的保护与已入队申请保留其申请时的几何快照，不会被 retroactive 改写，因此不会出现两套实验的范围锁互相污染。` +
            (granularity === 'bucket'
              ? '桶模式允许互不相交的语义范围因同桶而额外等待（UI 标记为「额外阻挡」），但桶并集覆盖原谓词，绝不会漏冲突。'
              : '精确模式下只有半开区间真正交叠才冲突；端点相接（如 [10,20) 与 [20,21)）不阻挡。'),
          { data: { granularity, bucketWidth: width } },
        );
      }
      break;
    }

    case 'step':
      s.lastOutcome = stepInPlace(s, action.sessionId);
      break;

    case 'abort':
      s.lastOutcome = manualAbortAction(s, action.sessionId);
      break;

    case 'restart':
      s.lastOutcome = restartAction(s, action.sessionId);
      break;
  }

  s.actionLog.push(action);
  return s;
}

/** 连续单步直到该会话阻塞或终态（“运行到底”辅助按钮用；最多 maxSteps 条） */
export function runSessionToBlock(s: ExperimentState, sessionId: string, maxSteps = 64): StepOutcome | undefined {
  let outcome: StepOutcome | undefined;
  for (let i = 0; i < maxSteps; i++) {
    const session = findSession(s, sessionId);
    if (!session) break;
    const exec = currentExec(s, session);
    if (exec && (exec.status === 'waiting' || exec.status === 'committed' || exec.status === 'aborted')) break;
    outcome = stepInPlace(s, sessionId);
    if (!outcome.ok || outcome.kind === 'blocked' || outcome.kind === 'committed' || outcome.kind === 'aborted') break;
  }
  return outcome;
}

/**
 * 防御性唤醒令牌校验：外部若持有旧执行的唤醒描述，只有当它仍对应
 * “该会话当前执行 + 队列中仍等待的同一申请”时才有效，否则记录 stale-event 并忽略。
 * （同步引擎内 pumpLocks 已按 execId 清理；此函数供重放/未来异步事件复用。）
 */
export function deliverWakeToken(
  s: ExperimentState,
  token: { sessionId: string; execId: number; waitId: number },
): { applied: boolean; reason: string } {
  const session = findSession(s, token.sessionId);
  const current = session ? currentExec(s, session) : undefined;
  const req = findRequest(s, token.waitId);
  if (!current || current.execId !== token.execId) {
    emit(s, 'stale-event', `忽略旧执行唤醒令牌 wait#${token.waitId}/exec#${token.execId}：会话当前执行为 #${current?.execId ?? '无'}，旧事件不得推进新执行。`, {
      sessionId: token.sessionId,
      execId: token.execId,
      data: token,
    });
    return { applied: false, reason: 'exec-not-current' };
  }
  if (!req || req.status !== 'waiting' || req.execId !== token.execId) {
    emit(s, 'stale-event', `忽略唤醒令牌 wait#${token.waitId}：申请已授予/取消或不存在。`, {
      sessionId: token.sessionId,
      execId: token.execId,
      data: token,
    });
    return { applied: false, reason: 'request-not-waiting' };
  }
  pumpLocks(s);
  return { applied: true, reason: 'pumped' };
}

export { policyLabel };
