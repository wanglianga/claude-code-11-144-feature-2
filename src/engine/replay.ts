// 导出 / 导入重放：
// 导出包包含 输入（实验元数据 + 初表 + 键别名 + 策略）、逐步操作日志 actions、
// 以及完整状态快照 stateSnapshot。导入时从初表重建空实验，按 actions 逐条
// applyAction 重放，再与快照逐切片比对，保证“界面与重放提交结果一致”。

import { applyAction, createExperiment } from './engine';
import { verifyAllScans } from './range';
import type { ExperimentExport, ExperimentState, ReplayReport, UserAction } from './types';

export const EXPORT_FORMAT = 'txn-lab-export' as const;
export const EXPORT_VERSION = 1 as const;

export function buildExport(state: ExperimentState, exportedAt: string): ExperimentExport {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt,
    experiment: {
      id: state.id,
      name: state.name,
      templateId: state.templateId,
      policy: state.policy,
      initialTable: structuredClone(state.initialTable),
      keyLabels: structuredClone(state.keyLabels),
    },
    actions: structuredClone(state.actionLog),
    stateSnapshot: structuredClone(state),
  };
}

/** 仅导出当前状态 JSON（持久化切片的完整快照） */
export function buildStateJson(state: ExperimentState): string {
  return JSON.stringify(state, null, 2);
}

export function isExportBundle(x: unknown): x is ExperimentExport {
  return (
    !!x &&
    typeof x === 'object' &&
    (x as ExperimentExport).format === EXPORT_FORMAT &&
    Array.isArray((x as ExperimentExport).actions) &&
    !!(x as ExperimentExport).experiment
  );
}

/** 从导出包的“输入 + 操作”重放出状态 */
export function replayBundle(bundle: ExperimentExport): ExperimentState {
  const meta = bundle.experiment;
  let s = createExperiment({
    id: meta.id,
    name: meta.name,
    templateId: meta.templateId,
    policy: meta.policy,
    initialTable: meta.initialTable,
    keyLabels: meta.keyLabels,
  });
  for (const action of bundle.actions as UserAction[]) {
    s = applyAction(s, action);
  }
  return s;
}

function shortJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 逐切片比对重放状态与导出快照，返回差异列表（空数组表示一致） */
export function compareStates(replayed: ExperimentState, snapshot: ExperimentState): string[] {
  const diffs: string[] = [];

  if (replayed.policy !== snapshot.policy) diffs.push(`策略不一致：重放=${replayed.policy} 快照=${snapshot.policy}`);
  if (shortJson(replayed.initialTable) !== shortJson(snapshot.initialTable)) diffs.push('初表不一致');
  if (shortJson(replayed.keyLabels) !== shortJson(snapshot.keyLabels)) diffs.push('键别名不一致');
  if (shortJson(replayed.values) !== shortJson(snapshot.values)) {
    diffs.push(`已提交表不一致：重放=${shortJson(replayed.values)} 快照=${shortJson(snapshot.values)}`);
  }
  if (replayed.commitSeq !== snapshot.commitSeq) diffs.push(`提交编号不一致：${replayed.commitSeq} vs ${snapshot.commitSeq}`);
  if (shortJson(replayed.commits) !== shortJson(snapshot.commits)) {
    diffs.push(`提交记录不一致：重放 ${replayed.commits.length} 条 / 快照 ${snapshot.commits.length} 条`);
  }
  if (shortJson(replayed.provenance) !== shortJson(snapshot.provenance)) diffs.push('提交溯源不一致');

  const rExecIds = Object.keys(replayed.executions).map(Number).sort((a, b) => a - b);
  const sExecIds = Object.keys(snapshot.executions).map(Number).sort((a, b) => a - b);
  if (shortJson(rExecIds) !== shortJson(sExecIds)) {
    diffs.push(`执行编号集合不一致：重放 [${rExecIds}] vs 快照 [${sExecIds}]`);
  }
  for (const id of rExecIds) {
    const a = replayed.executions[id];
    const b = snapshot.executions[id];
    if (!b) continue;
    const fields: (keyof typeof a)[] = ['status', 'pc', 'startStamp', 'restartOf', 'waitRequestId', 'stepsExecuted', 'commitSeq', 'abortReason'];
    for (const f of fields) {
      if (a[f] !== b[f]) {
        diffs.push(`执行 #${id} 字段 ${String(f)} 不一致：重放=${String(a[f])} 快照=${String(b[f])}`);
      }
    }
    if (shortJson(a.locals) !== shortJson(b.locals)) diffs.push(`执行 #${id} 局部变量不一致`);
    if (shortJson(a.writeSet) !== shortJson(b.writeSet)) diffs.push(`执行 #${id} 私有写集不一致`);
    if (shortJson(a.script) !== shortJson(b.script)) diffs.push(`执行 #${id} 脚本快照不一致`);
  }

  // 锁与队列（边是派生数据，也应一致）
  const rLockKeys = Object.keys(replayed.locks).sort();
  const sLockKeys = Object.keys(snapshot.locks).sort();
  if (shortJson(rLockKeys) !== shortJson(sLockKeys)) diffs.push(`锁表键集合不一致：[${rLockKeys}] vs [${sLockKeys}]`);
  for (const k of rLockKeys) {
    const rl = replayed.locks[k];
    const sl = snapshot.locks[k];
    if (!sl) continue;
    const rHold = rl.holders.map((h) => `${h.execId}:${h.mode}`).sort().join(',');
    const sHold = sl.holders.map((h) => `${h.execId}:${h.mode}`).sort().join(',');
    if (rHold !== sHold) diffs.push(`键 ${k} 持锁者不一致：重放[${rHold}] 快照[${sHold}]`);
    const rQ = rl.queue.map((q) => `${q.id}:e${q.execId}:${q.mode}:${q.status}`).join('|');
    const sQ = sl.queue.map((q) => `${q.id}:e${q.execId}:${q.mode}:${q.status}`).join('|');
    if (rQ !== sQ) diffs.push(`键 ${k} 等待队列不一致：重放[${rQ}] 快照[${sQ}]`);
  }

  // 范围谓词结果：逐键、逐值、原谓词、实际保护、私有覆盖全部深比（不只比行数）
  if (shortJson(replayed.scanResults) !== shortJson(snapshot.scanResults)) {
    diffs.push(
      `SCAN 谓词结果不一致：重放 ${replayed.scanResults.length} 次 / 快照 ${snapshot.scanResults.length} 次` +
        `（需逐键核对键值、[l,r) 资格与实际保护，而非仅行数）`,
    );
  }

  // 范围锁/队列：粒度设置、持有保护（几何/模式/归属/指令）与 FIFO 队列摘要必须一致
  if (replayed.rangeLocks.granularity !== snapshot.rangeLocks.granularity) {
    diffs.push(`范围粒度不一致：重放=${replayed.rangeLocks.granularity} 快照=${snapshot.rangeLocks.granularity}`);
  }
  if (replayed.rangeLocks.bucketWidth !== snapshot.rangeLocks.bucketWidth) {
    diffs.push('范围桶宽不一致');
  }
  const rProt = replayed.rangeLocks.protections
    .map((p) => `${p.id}:e${p.execId}:${p.mode}:${p.target.kind}#${p.target.instrIndex}:${p.intervals.map((i) => `[${i.lo},${i.hi})`).join('+')}`)
    .sort()
    .join('|');
  const sProt = snapshot.rangeLocks.protections
    .map((p) => `${p.id}:e${p.execId}:${p.mode}:${p.target.kind}#${p.target.instrIndex}:${p.intervals.map((i) => `[${i.lo},${i.hi})`).join('+')}`)
    .sort()
    .join('|');
  if (rProt !== sProt) diffs.push(`范围保护集合不一致：重放[${rProt}] 快照[${sProt}]`);
  const rRQ = replayed.rangeLocks.queue
    .map((q) => `${q.id}:e${q.execId}:${q.mode}:${q.status}:seq${q.enqueueSeq}:${q.intervals.map((i) => `[${i.lo},${i.hi})`).join('+')}`)
    .join('|');
  const sRQ = snapshot.rangeLocks.queue
    .map((q) => `${q.id}:e${q.execId}:${q.mode}:${q.status}:seq${q.enqueueSeq}:${q.intervals.map((i) => `[${i.lo},${i.hi})`).join('+')}`)
    .join('|');
  if (rRQ !== sRQ) diffs.push(`范围等待队列不一致：重放[${rRQ}] 快照[${sRQ}]`);

  if (replayed.trajectory.length !== snapshot.trajectory.length) {
    diffs.push(`轨迹长度不一致：重放 ${replayed.trajectory.length} 事件 / 快照 ${snapshot.trajectory.length} 事件`);
  } else {
    for (let i = 0; i < replayed.trajectory.length; i++) {
      const a = replayed.trajectory[i];
      const b = snapshot.trajectory[i];
      if (a.seq !== b.seq || a.kind !== b.kind || a.message !== b.message) {
        diffs.push(`轨迹第 ${i + 1} 条不一致：重放[#${a.seq} ${a.kind} ${a.message.slice(0, 40)}] 快照[#${b.seq} ${b.kind} ${b.message.slice(0, 40)}]`);
        break; // 轨迹只要有一条不同就足以判定，避免刷屏
      }
    }
  }

  if (shortJson(replayed.sessions.map((x) => ({ id: x.id, name: x.name, text: x.scriptText, v: x.scriptVersion, stamp: x.startStamp, cur: x.currentExecId }))) !==
    shortJson(snapshot.sessions.map((x) => ({ id: x.id, name: x.name, text: x.scriptText, v: x.scriptVersion, stamp: x.startStamp, cur: x.currentExecId })))) {
    diffs.push('会话元数据/脚本文本/版本不一致');
  }

  return diffs;
}

/** 重放并产出报告 */
export function replayWithReport(bundle: ExperimentExport): { state: ExperimentState; report: ReplayReport } {
  const state = replayBundle(bundle);
  const diffs = bundle.stateSnapshot ? compareStates(state, bundle.stateSnapshot) : [];
  // 对重放出的每一次 SCAN 做逐键/谓词资格/保护覆盖/私有覆盖自洽核验
  const scanChecks = verifyAllScans(state);
  for (const check of scanChecks) {
    if (!check.ok) diffs.push(...check.problems.map((p) => `扫描核验：${p}`));
  }
  const report: ReplayReport = {
    consistent: diffs.length === 0 && scanChecks.every((c) => c.ok),
    diffs,
    scanChecks,
    replayed: {
      commitCount: state.commits.length,
      executionCount: Object.keys(state.executions).length,
      eventCount: state.trajectory.length,
      waitingCount: Object.values(state.locks).reduce((n, l) => n + l.queue.length, 0),
      rangeWaitingCount: state.rangeLocks.queue.length,
      scanCount: state.scanResults.length,
      committedExecs: Object.values(state.executions)
        .filter((e) => e.status === 'committed')
        .map((e) => e.execId)
        .sort((a, b) => a - b),
      abortedExecs: Object.values(state.executions)
        .filter((e) => e.status === 'aborted')
        .map((e) => e.execId)
        .sort((a, b) => a - b),
      finalValues: { ...state.values },
    },
  };
  return { state, report };
}

/** 从任意 JSON 文本解析导出包（兼容直接粘贴） */
export function parseExportJson(text: string): ExperimentExport {
  const data = JSON.parse(text) as unknown;
  if (!isExportBundle(data)) {
    throw new Error('不是有效的实验导出包（缺少 format=txn-lab-export 或 actions）');
  }
  return data;
}
