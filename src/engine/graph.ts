// 等待关系图：依赖分析、Wait-For 边构造与环检测。
//
// 关键语义（题目硬性要求）：
// 1. 共享锁 S 之间可共存；排他锁 X 与任何其他持有者冲突。
// 2. 升级（S -> X）保留本事务自己的 S 锁，只与“其他持有者”冲突。
// 3. 等待队列按申请序 FIFO，不得插队：新申请不仅等当前持锁者，
//    还等队列中排在前面的所有未决申请（queue-order 边）。
//    因此不能只看当前持锁者来画依赖。
// 4. 范围锁与基础记录锁纳入同一套区间兼容判断：记录锁键 k 等价于区间 [k,k+1)；
//    SCAN 的谓词保护是 [l,r)（或桶扩张后的若干桶）。只有半开区间实际交叠且模式冲突才阻挡；
//    粗桶碰撞但原谓词不重叠的边标记 scope='extra'（额外阻挡），语义交叠标记 'real'。

import type {
  BlockScope,
  ExperimentState,
  Interval,
  LockMode,
  WaitEdge,
  WaitRequest,
} from './types';
import { classifyScope, intervalsOverlap, pointInterval } from './range';

/** 申请模式 req 与已持有模式 held 是否冲突（持有者属于另一个事务时才调用） */
export function modesConflict(req: LockMode, held: LockMode): boolean {
  if (req === 'X' || held === 'X') return true;
  return false; // S 与 S 共存
}

export function sessionNameOf(state: ExperimentState, sessionId: string): string {
  return state.sessions.find((s) => s.id === sessionId)?.name ?? sessionId;
}

export function execSessionId(state: ExperimentState, execId: number): string | undefined {
  return state.executions[execId]?.sessionId;
}

function edge(
  state: ExperimentState,
  fromExecId: number,
  toExecId: number,
  key: number,
  reason: WaitEdge['reason'],
  detail: string,
): WaitEdge {
  const fromSid = state.executions[fromExecId]?.sessionId ?? '';
  const toSid = state.executions[toExecId]?.sessionId ?? '';
  return {
    fromExecId,
    fromSessionId: fromSid,
    toExecId,
    toSessionId: toSid,
    key,
    reason,
    detail: `${detail}（${sessionNameOf(state, fromSid)}#${fromExecId} → ${sessionNameOf(state, toSid)}#${toExecId}，键 ${key}）`,
  };
}

/** 带区间几何/阻挡性质的边（范围锁与跨子系统统一判断使用） */
function intervalEdge(
  state: ExperimentState,
  fromExecId: number,
  toExecId: number,
  key: number,
  reason: WaitEdge['reason'],
  detail: string,
  geometry: Interval,
  scope: BlockScope,
): WaitEdge {
  const e = edge(state, fromExecId, toExecId, key, reason, detail);
  e.geometry = { ...geometry };
  e.scope = scope;
  const fromSid = state.executions[fromExecId]?.sessionId ?? '';
  const toSid = state.executions[toExecId]?.sessionId ?? '';
  e.detail = `${detail}（${sessionNameOf(state, fromSid)}#${fromExecId} → ${sessionNameOf(
    state,
    toSid,
  )}#${toExecId}，实际区间 [${geometry.lo}, ${geometry.hi}) · ${
    scope === 'real' ? '语义交叠·真正阻挡' : '粗桶碰撞·额外阻挡'
  }）`;
  return e;
}

/** 统一的“已持有区间”视图：基础记录锁（键 k → [k,k+1)）+ 范围保护（含多桶） */
export interface HeldIntervalView {
  execId: number;
  sessionId: string;
  mode: LockMode;
  /** 实际几何（桶模式下是某个桶区间） */
  interval: Interval;
  /** 持有者的原始语义区间（用于 real/extra 分类） */
  semantic: Interval[];
  source: 'record' | 'range';
}

export function collectHeldIntervals(state: ExperimentState): HeldIntervalView[] {
  const out: HeldIntervalView[] = [];
  for (const lock of Object.values(state.locks)) {
    const iv = pointInterval(lock.key);
    for (const h of lock.holders) {
      out.push({
        execId: h.execId,
        sessionId: h.sessionId,
        mode: h.mode,
        interval: iv,
        semantic: [iv],
        source: 'record',
      });
    }
  }
  for (const p of state.rangeLocks?.protections ?? []) {
    for (const iv of p.intervals) {
      out.push({
        execId: p.execId,
        sessionId: p.sessionId,
        mode: p.mode,
        interval: iv,
        semantic: p.semanticIntervals,
        source: 'range',
      });
    }
  }
  return out;
}

/** 跨子系统的前序队列请求（记录队列 + 区间队列）中与给定区间交叠、且申请序更早者 */
function earlierOverlappingQueued(
  state: ExperimentState,
  selfExecId: number,
  selfSeq: number,
  selfIntervals: Interval[],
  /** 记录申请调用时跳过自己所在的键队列（本地 (b) 已覆盖其前序） */
  skipRecordLockKey?: number,
): WaitEdge[] {
  const edges: WaitEdge[] = [];

  // 区间 FIFO 全局队列
  for (const rq of state.rangeLocks?.queue ?? []) {
    if (rq.execId === selfExecId || rq.enqueueSeq >= selfSeq) continue;
    const hit = rq.intervals.find((iv) => selfIntervals.some((s) => intervalsOverlap(s, iv)));
    if (!hit) continue;
    const scope = classifyScope(selfIntervals, rq.semanticIntervals, selfIntervals, rq.intervals);
    edges.push(
      intervalEdge(
        state,
        selfExecId,
        rq.execId,
        hit.lo,
        'queue-order',
        `区间队列前序申请 #${rq.id}（执行 #${rq.execId}，${rq.mode}${rq.isUpgrade ? ' 升级' : ''}，申请序 ${rq.enqueueSeq}）的保护与本申请交叠，按统一 FIFO 不得插队`,
        hit,
        scope,
      ),
    );
  }

  // 基础记录锁各键队列（不同整数键的点区间互不交叠，这里主要服务区间申请）
  for (const lock of Object.values(state.locks)) {
    if (skipRecordLockKey != null && lock.key === skipRecordLockKey) continue;
    const keyIv = pointInterval(lock.key);
    if (!selfIntervals.some((s) => intervalsOverlap(s, keyIv))) continue;
    for (const qr of lock.queue) {
      if (qr.execId === selfExecId || qr.enqueueSeq >= selfSeq) continue;
      const scope = classifyScope(selfIntervals, [keyIv], selfIntervals, [keyIv]);
      edges.push(
        intervalEdge(
          state,
          selfExecId,
          qr.execId,
          lock.key,
          'queue-order',
          `记录键 ${lock.key} 队列中的前序申请 #${qr.id}（执行 #${qr.execId}，${qr.mode}${qr.isUpgrade ? ' 升级' : ''}，申请序 ${qr.enqueueSeq}）与本区间交叠，按 FIFO 不得插队`,
          keyIv,
          scope,
        ),
      );
    }
  }
  return edges;
}

/**
 * 分析某个（已在队列中或即将入队的）申请的全部依赖。
 * @param queueIndex 该申请在队列中的位置；新申请传当前队列长度（排在队尾）。
 * @param selfEnqueueSeq 该申请的全局申请序；即将入队时传 s.seq.wait+1，已入队刷新时传 q.enqueueSeq。
 */
export function dependencyAnalysis(
  state: ExperimentState,
  execId: number,
  key: number,
  mode: LockMode,
  isUpgrade: boolean,
  queueIndex: number,
  selfEnqueueSeq?: number,
): WaitEdge[] {
  const edges: WaitEdge[] = [];
  const lock = state.locks[String(key)];
  if (!lock) return edges;

  // (a) 当前持锁者中与本申请冲突的“其他事务”。
  //     升级时自己的 S 也是 holders 之一，按 execId 排除自身。
  for (const h of lock.holders) {
    if (h.execId === execId) continue;
    if (modesConflict(mode, h.mode)) {
      const reqDesc = isUpgrade ? `S→X 升级申请 ${mode}` : `申请 ${mode} 锁`;
      edges.push(
        edge(
          state,
          execId,
          h.execId,
          key,
          'holder-conflict',
          `${reqDesc}与持有者 ${h.mode} 锁冲突`,
        ),
      );
    }
  }

  // (b) FIFO 队列中排在本申请之前的所有未决请求：它们不获批，本申请就不能越过。
  const predecessors = lock.queue.slice(0, queueIndex);
  predecessors.forEach((q: WaitRequest, pos) => {
    if (q.execId === execId) return;
    edges.push(
      edge(
        state,
        execId,
        q.execId,
        key,
        'queue-order',
        `申请序第 ${pos + 1} 位的前序请求（${q.mode}${q.isUpgrade ? ' 升级' : ''}）尚在队列，按 FIFO 不得插队`,
      ),
    );
  });

  // (c) 统一兼容：本记录锁等价于区间 [key,key+1)，还要与“范围保护”的实际区间做交叠判断。
  //     同事务自己的范围保护跳过（可重入；S→X 升级由引擎按 isUpgrade 处理）。
  const keyIv = pointInterval(key);
  for (const p of state.rangeLocks?.protections ?? []) {
    if (p.execId === execId) continue;
    for (const pi of p.intervals) {
      if (!intervalsOverlap(keyIv, pi)) continue;
      if (!modesConflict(mode, p.mode)) continue; // S 记录读与 S 范围扫描可共存
      const scope = classifyScope([keyIv], p.semanticIntervals, [keyIv], p.intervals);
      edges.push(
        intervalEdge(
          state,
          execId,
          p.execId,
          key,
          'holder-conflict',
          `记录${mode}锁（键 ${key} → [${key},${key + 1})）与范围保护 ${p.mode}（${p.target.kind === 'scan' ? `SCAN [${p.target.predicate?.lo},${p.target.predicate?.hi})` : `键 ${p.target.key}`}）冲突`,
          pi,
          scope,
        ),
      );
    }
  }

  // (d) 统一 FIFO：更早入队、且区间与本记录键交叠的区间/其他记录队列申请都是前序阻挡。
  //     本键队列的本地前序已由 (b) 覆盖，这里跳过本键队列避免重复边。
  const mySeq = selfEnqueueSeq ?? state.seq.wait + 1;
  edges.push(...earlierOverlappingQueued(state, execId, mySeq, [keyIv], key));

  // 去重（同一对事务+键+原因只保留一条；区间边保留各自几何由调用方使用 q.edges 全量）
  const seen = new Set<string>();
  return edges.filter((e) => {
    const k = `${e.fromExecId}->${e.toExecId}|${e.key}|${e.reason}|${e.geometry?.lo ?? ''}-${e.geometry?.hi ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 区间申请（SCAN / INSERT / DELETE / 点写的范围保护）的统一依赖分析 */
export interface RangeRequestSpec {
  execId: number;
  mode: LockMode;
  isUpgrade: boolean;
  /** 实际保护区间（桶扩张后） */
  intervals: Interval[];
  /** 原始语义区间 */
  semanticIntervals: Interval[];
  /** 全局申请序；尚未入队传 s.seq.wait+1 */
  enqueueSeq: number;
  /** 代表键（区间起点） */
  key: number;
}

export function analyzeRangeDependencies(state: ExperimentState, req: RangeRequestSpec): WaitEdge[] {
  const edges: WaitEdge[] = [];

  // (a) 所有已持有区间（记录锁 + 范围保护）中与本申请实际区间交叠且模式冲突的“其他事务”。
  for (const h of collectHeldIntervals(state)) {
    if (h.execId === req.execId) continue;
    const hit = req.intervals.find((iv) => intervalsOverlap(iv, h.interval));
    if (!hit) continue;
    if (!modesConflict(req.mode, h.mode)) continue; // S-S 共存
    const scope = classifyScope(req.semanticIntervals, h.semantic, req.intervals, [h.interval]);
    edges.push(
      intervalEdge(
        state,
        req.execId,
        h.execId,
        hit.lo,
        'holder-conflict',
        `区间申请 ${req.mode}${req.isUpgrade ? '（S→X 升级）' : ''} 与持有者 ${h.mode}（${h.source === 'record' ? `记录键 ${h.interval.lo}` : '范围保护'}）在实际区间 [${hit.lo},${hit.hi}) 冲突`,
        hit,
        scope,
      ),
    );
  }

  // (b) 所有更早入队且区间交叠的未决申请（区间队列 + 记录队列），统一 FIFO 不得插队。
  edges.push(...earlierOverlappingQueued(state, req.execId, req.enqueueSeq, req.intervals));

  // 去重：同一对事务 + 原因 + 实际几何只留一条
  const seen = new Set<string>();
  return edges.filter((e) => {
    const k = `${e.fromExecId}->${e.toExecId}|${e.reason}|${e.geometry?.lo ?? ''}-${e.geometry?.hi ?? ''}|${e.scope ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 为当前所有等待请求重建完整 Wait-For 边集（记录队列 + 区间队列，统一兼容） */
export function buildWaitEdges(state: ExperimentState): WaitEdge[] {
  const all: WaitEdge[] = [];
  for (const lock of Object.values(state.locks)) {
    lock.queue.forEach((q, idx) => {
      const fresh = dependencyAnalysis(state, q.execId, q.key, q.mode, q.isUpgrade, idx, q.enqueueSeq);
      // 回写请求上的快照边，供 UI 与裁决解释使用
      q.edges = fresh;
      all.push(...fresh);
    });
  }
  for (const rq of state.rangeLocks?.queue ?? []) {
    const fresh = analyzeRangeDependencies(state, rq);
    rq.edges = fresh;
    all.push(...fresh);
  }
  const seen = new Set<string>();
  return all.filter((e) => {
    const k = `${e.fromExecId}->${e.toExecId}|${e.key}|${e.reason}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 构造邻接表（执行编号 -> 目标执行编号集合） */
export function buildAdjacency(edges: WaitEdge[]): Map<number, Set<number>> {
  const adj = new Map<number, Set<number>>();
  for (const e of edges) {
    if (!adj.has(e.fromExecId)) adj.set(e.fromExecId, new Set());
    adj.get(e.fromExecId)!.add(e.toExecId);
  }
  return adj;
}

/**
 * 枚举有向图中的所有简单环，每个环以环上最小执行编号为起点规范化，
 * 返回形如 [a, b, c] 的序列（边 a→b→c→a）。图规模很小，直接 DFS。
 */
export function findCycles(edges: WaitEdge[]): number[][] {
  const adj = buildAdjacency(edges);
  const nodes = [...adj.keys()].sort((a, b) => a - b);
  const cycles: number[][] = [];
  const seenCycle = new Set<string>();

  for (const start of nodes) {
    const path: number[] = [start];
    const visited = new Set<number>([start]);

    const dfs = (cur: number) => {
      const nexts = adj.get(cur);
      if (!nexts) return;
      for (const nxt of [...nexts].sort((a, b) => a - b)) {
        if (nxt === start && path.length >= 2) {
          // 只保留以最小节点 start 开头的环：start 必须是环上最小编号
          const minInCycle = Math.min(...path);
          if (minInCycle === start) {
            const key = path.join('>');
            if (!seenCycle.has(key)) {
              seenCycle.add(key);
              cycles.push([...path]);
            }
          }
        } else if (!visited.has(nxt) && nxt > start) {
          // nxt > start 保证每个环只从其最小节点发起一次
          visited.add(nxt);
          path.push(nxt);
          dfs(nxt);
          path.pop();
          visited.delete(nxt);
        }
      }
    };
    dfs(start);
  }
  return cycles;
}

/** 环上全部执行编号（去重） */
export function cycleNodes(cycles: number[][]): number[] {
  const set = new Set<number>();
  cycles.forEach((c) => c.forEach((id) => set.add(id)));
  return [...set].sort((a, b) => a - b);
}

/** 给定等待边，返回某执行的全部直接依赖目标（用于年龄比较等） */
export function directBlockers(edges: WaitEdge[], execId: number): WaitEdge[] {
  return edges.filter((e) => e.fromExecId === execId);
}
