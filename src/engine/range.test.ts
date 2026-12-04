// 范围谓词锁 / SCAN / INSERT / DELETE 专项测试。
// 全部等待、交叠分类、唤醒、裁决与重放都由引擎真实状态机产生，不硬编码结果。
// 运行：npx vitest run src/engine/range.test.ts

import { describe, expect, it } from 'vitest';
import { applyAction, createExperiment } from './engine';
import { createStateFromScenario, getScenario } from './scenarios';
import { buildExport, parseExportJson, replayWithReport } from './replay';
import { parseScript, serializeScript } from './script';
import { MemoryKV } from '../persistence/kv';
import { loadExperimentSlices, saveExperimentSlices } from '../persistence/idb';
import { intervalsOverlap, pointInterval, verifyScanRecord } from './range';
import type { ExperimentState, UserAction } from './types';

// ---------------------------------------------------------------------------
// 测试工具
// ---------------------------------------------------------------------------

function lab(initialTable: Record<string, number> = {}, policy: 'deadlock' | 'wait-die' = 'deadlock', id = 'range-test'): ExperimentState {
  return createExperiment({ id, name: '范围锁测试', policy, initialTable, keyLabels: {} });
}

function add(s: ExperimentState, id: string, text: string, name?: string, color = '#4f8cff'): ExperimentState {
  return applyAction(s, { t: 'create-session', id, name: name ?? id, text, color });
}

function step(s: ExperimentState, sid: string): ExperimentState {
  return applyAction(s, { t: 'step', sessionId: sid });
}

function steps(s: ExperimentState, sid: string, n: number): ExperimentState {
  for (let i = 0; i < n; i++) s = step(s, sid);
  return s;
}

function action(s: ExperimentState, a: UserAction): ExperimentState {
  return applyAction(s, a);
}

function execOf(s: ExperimentState, sid: string) {
  const session = s.sessions.find((x) => x.id === sid)!;
  return s.executions[session.currentExecId!];
}

function rangeWaitFor(s: ExperimentState, sid: string) {
  const e = execOf(s, sid);
  return s.rangeLocks.queue.find((q) => q.id === e.waitRequestId);
}

function rangeWaitEvents(s: ExperimentState, sid: string) {
  return s.trajectory.filter((e) => e.sessionId === sid && e.kind === 'wait-enqueue' && (e.data as { range?: boolean })?.range);
}

function exportAndReplay(s: ExperimentState) {
  const bundle = buildExport(s, '2026-12-04T00:00:00.000Z');
  const parsed = parseExportJson(JSON.stringify(bundle));
  return replayWithReport(parsed);
}

const T1_SCAN = `BEGIN
SCAN 10 20 -> s1
SCAN 10 20 -> s2
COMMIT`;
const T2_INSERT15 = `BEGIN
INSERT 15 = 150
COMMIT`;
const T3_INSERT25 = `BEGIN
INSERT 25 = 250
COMMIT`;

// ---------------------------------------------------------------------------
// DSL
// ---------------------------------------------------------------------------

describe('范围指令 DSL 解析与域校验', () => {
  it('解析 SCAN（含/不含变量）、INSERT、DELETE 并保留端点', () => {
    const p = parseScript('BEGIN\nSCAN 10 20 -> rows\nSCAN 0 10000\nINSERT 9999 = 42\nDELETE 0\nCOMMIT');
    expect(p.errors).toEqual([]);
    expect(p.instructions.map((i) => i.kind)).toEqual(['BEGIN', 'SCAN', 'SCAN', 'INSERT', 'DELETE', 'COMMIT']);
    expect(p.instructions[1]).toMatchObject({ kind: 'SCAN', l: 10, r: 20, varName: 'rows' });
    expect(p.instructions[2]).toMatchObject({ kind: 'SCAN', l: 0, r: 10000, varName: undefined });
    expect(p.instructions[3]).toMatchObject({ kind: 'INSERT', key: 9999, expr: { kind: 'lit', value: 42 } });
    expect(p.instructions[4]).toMatchObject({ kind: 'DELETE', key: 0 });
    // 序列化往返
    const text = serializeScript(p.instructions);
    const p2 = parseScript(text);
    expect(p2.errors).toEqual([]);
    expect(p2.instructions.map((i) => i.kind)).toEqual(p.instructions.map((i) => i.kind));
  });

  it('SCAN 严格要求 0 <= l < r <= 10000', () => {
    for (const bad of ['SCAN 0 0', 'SCAN 5 5', 'SCAN -1 10', 'SCAN 0 10001', 'SCAN 10 5', 'SCAN 10', 'SCAN abc 20', 'SCAN 10 99999999999999999999']) {
      const p = parseScript(bad);
      expect(p.errors.length, `应拒绝：${bad}`).toBeGreaterThan(0);
    }
    for (const good of ['SCAN 0 1', 'SCAN 9999 10000', 'SCAN 10 20']) {
      expect(parseScript(good).errors, `应接受：${good}`).toEqual([]);
    }
  });

  it('INSERT/DELETE 键域固定 0..9999，表达式复用 PUT 文法', () => {
    expect(parseScript('INSERT 10000 = 1').errors.length).toBeGreaterThan(0);
    expect(parseScript('INSERT -1 = 1').errors.length).toBeGreaterThan(0);
    expect(parseScript('DELETE 10000').errors.length).toBeGreaterThan(0);
    expect(parseScript('INSERT 15 = a + 3').errors).toEqual([]);
    expect(parseScript('INSERT 15 = ghost').errors).toEqual([]);
    expect(parseScript('INSERT 15 = ghost + 1').errors).toEqual([]);
  });

  it('range-predicate-lock 模板 10 个会话脚本全部无解析错误', () => {
    const tpl = getScenario('range-predicate-lock')!;
    expect(tpl).toBeTruthy();
    const s = createStateFromScenario(tpl);
    expect(s.sessions).toHaveLength(10);
    for (const sess of s.sessions) {
      expect(sess.script.length).toBeGreaterThan(0);
      expect(parseScript(sess.scriptText).errors).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// 核心叙事：精确区间 T1/T2/T3（题目规定时序）
// ---------------------------------------------------------------------------

describe('核心叙事 · 精确区间：T1 扫[10,20) / T2 插15等待 / T3 插25先走 / T1 再扫仍空 / 提交后 T2 插入', () => {
  function drivePrecise(): ExperimentState {
    let s = lab();
    s = add(s, 't1', T1_SCAN, 'T1');
    s = add(s, 't2', T2_INSERT15, 'T2');
    s = add(s, 't3', T3_INSERT25, 'T3');

    s = steps(s, 't1', 2); // BEGIN + SCAN 10 20
    const scan1 = s.scanResults[0];
    expect(scan1).toMatchObject({ l: 10, r: 20, empty: true, keys: [] });
    expect(scan1.actualIntervals).toEqual([{ lo: 10, hi: 20 }]);
    expect(s.rangeLocks.protections).toHaveLength(1);
    expect(s.rangeLocks.protections[0]).toMatchObject({ mode: 'S', granularity: 'precise' });

    // T2：BEGIN + INSERT 15 → 真实范围冲突，阻塞
    s = steps(s, 't2', 2);
    const t2 = execOf(s, 't2');
    expect(t2.status).toBe('waiting');
    expect(t2.pc).toBe(1); // 停在 INSERT（下标 1）
    const rq2 = rangeWaitFor(s, 't2')!;
    expect(rq2.intervals).toEqual([{ lo: 15, hi: 16 }]);
    const edgeT1 = rq2.edges.find((e) => e.toExecId === execOf(s, 't1').execId && e.reason === 'holder-conflict');
    expect(edgeT1).toBeTruthy();
    expect(edgeT1!.scope).toBe('real');
    expect(edgeT1!.geometry).toEqual({ lo: 15, hi: 16 });

    // T3：BEGIN + INSERT 25 → 精确区间不重叠，立即授予并完成，0 次等待
    s = steps(s, 't3', 2);
    const t3 = execOf(s, 't3');
    expect(t3.status).toBe('running');
    expect(t3.writeSet['25']?.value).toBe(250);
    expect(rangeWaitEvents(s, 't3')).toHaveLength(0);
    expect(s.rangeLocks.queue.map((q) => q.execId)).toEqual([t2.execId]);

    // T3 提交（无关事务可先走完整事务）
    s = step(s, 't3');
    expect(s.values['25']).toBe(250);
    expect(s.commits.some((c) => c.sessionId === 't3')).toBe(true);

    // T1 第二次扫描：同事务重入复用谓词保护；仍无 15
    s = step(s, 't1');
    // 脚本下标：BEGIN=0、SCAN1=1、SCAN2=2、COMMIT=3；SCAN2 完成后 PC=3（指向 COMMIT）
    expect(execOf(s, 't1').pc).toBe(3);
    const scan2 = s.scanResults[1];
    expect(scan2.l).toBe(10);
    expect(scan2.keys).toEqual([]);
    expect(scan2.empty).toBe(true);
    expect(s.scanResults).toHaveLength(2);
    // 两次扫描共用同一条 S 范围保护（可重入，没有产生第二条保护/排队）
    expect(s.rangeLocks.protections.filter((p) => p.execId === execOf(s, 't1').execId && p.target.kind === 'scan')).toHaveLength(1);

    // T1 提交 → 释放 [10,20)，FIFO 唤醒 T2（指令仍停在 INSERT，需再单步）
    s = step(s, 't1');
    expect(s.commits.some((c) => c.sessionId === 't1')).toBe(true);
    const t2Woken = execOf(s, 't2');
    expect(t2Woken.status).toBe('running');
    expect(t2Woken.pc).toBe(1);
    expect(s.rangeLocks.queue).toEqual([]);
    expect(s.rangeLocks.protections.some((p) => p.execId === t2Woken.execId && p.mode === 'X')).toBe(true);

    // T2 完成 INSERT 并 COMMIT
    s = steps(s, 't2', 2);
    expect(s.values['15']).toBe(150);
    expect(s.commits.map((c) => c.sessionId)).toEqual(['t3', 't1', 't2']);
    // 全部范围保护/队列清空
    expect(s.rangeLocks.protections).toEqual([]);
    expect(s.rangeLocks.queue).toEqual([]);

    // 等待指令数记录：T2 恰 1 条区间等待指令；T3 为 0
    expect(rangeWaitEvents(s, 't2')).toHaveLength(1);
    expect(rangeWaitEvents(s, 't3')).toHaveLength(0);

    // 扫描核验 + 导出重放一致
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.diffs).toEqual([]);
    expect(report.scanChecks.every((c) => c.ok)).toBe(true);
    expect(report.replayed.scanCount).toBe(2);
    return s;
  }

  it('精确模式完整叙事：真实范围保护解释了第二次扫描仍无 15，提交后 T2 才插入', () => {
    drivePrecise();
  });
});

// ---------------------------------------------------------------------------
// 桶模式对照：宽 100 桶 → T3(25) 被额外挡住（extra），但不漏冲突
// ---------------------------------------------------------------------------

describe('固定宽度桶 W=100 · 额外阻挡分类与 FIFO', () => {
  it('T1 谓词扩成 [0,100)；T2(15) 真冲突；T3(25) 仅桶碰撞被标 extra 并等待；提交后按 FIFO 依次放行', () => {
    let s = lab();
    s = action(s, { t: 'set-range-mode', granularity: 'bucket', bucketWidth: 100 });
    s = add(s, 't1', T1_SCAN, 'T1');
    s = add(s, 't2', T2_INSERT15, 'T2');
    s = add(s, 't3', T3_INSERT25, 'T3');

    s = steps(s, 't1', 2);
    const scan1 = s.scanResults[0];
    expect(scan1.actualIntervals).toEqual([{ lo: 0, hi: 100 }]);
    expect(scan1.bucketIndexes).toEqual([0]);
    expect(scan1.granularity).toBe('bucket');

    s = steps(s, 't2', 2); // T2 INSERT 15 阻塞
    const t2 = execOf(s, 't2');
    const rq2 = rangeWaitFor(s, 't2')!;
    expect(rq2.intervals).toEqual([{ lo: 0, hi: 100 }]); // 点键也扩张到所在桶
    expect(rq2.edges.some((e) => e.scope === 'real')).toBe(true);

    s = steps(s, 't3', 2); // T3 INSERT 25：桶碰撞 → 也阻塞
    const t3 = execOf(s, 't3');
    expect(t3.status).toBe('waiting');
    const rq3 = rangeWaitFor(s, 't3')!;
    expect(rq3.intervals).toEqual([{ lo: 0, hi: 100 }]);
    const extraEdge = rq3.edges.find((e) => e.scope === 'extra');
    expect(extraEdge).toBeTruthy();
    // extra 边的语义双方区间并不交叠：T3 语义 [25,26) vs T1 原谓词 [10,20)
    expect(intervalsOverlap({ lo: 25, hi: 26 }, { lo: 10, hi: 20 })).toBe(false);
    // 队列顺序 T2 在前、T3 在后（全局申请序）
    expect(s.rangeLocks.queue.map((q) => q.execId)).toEqual([t2.execId, t3.execId]);
    // 无关事务 T3 的等待指令数 = 1（同一条 INSERT 申请，没有重复入队）
    expect(rangeWaitEvents(s, 't3')).toHaveLength(1);

    // T1 第二次扫描仍空（桶保护覆盖），随后提交
    s = step(s, 't1');
    expect(s.scanResults[1].keys).toEqual([]);
    s = step(s, 't1'); // COMMIT
    // T1 释放后 T2 获授予；T3 仍被 T2 刚获得的 X 桶保护挡住（X-X，且语义不交叠=extra）
    expect(execOf(s, 't2').status).toBe('running');
    expect(execOf(s, 't3').status).toBe('waiting');
    const rq3b = s.rangeLocks.queue.find((q) => q.execId === t3.execId)!;
    expect(rq3b.edges.some((e) => e.scope === 'extra')).toBe(true);

    // T2 完成 INSERT + COMMIT → 释放桶 X → T3 唤醒
    s = steps(s, 't2', 2);
    expect(s.values['15']).toBe(150);
    expect(execOf(s, 't3').status).toBe('running');
    // T3 完成 INSERT + COMMIT
    s = steps(s, 't3', 2);
    expect(s.values['25']).toBe(250);
    expect(s.rangeLocks.queue).toEqual([]);
    expect(s.rangeLocks.protections).toEqual([]);

    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.diffs).toEqual([]);
  });

  it('桶模式切换动作进入操作日志并可重放；切换不改写已持有保护的几何快照', () => {
    let s = lab();
    s = add(s, 't1', 'BEGIN\nSCAN 10 20 -> a\n', 'T1');
    s = steps(s, 't1', 2); // precise 下持有 [10,20)
    const held = s.rangeLocks.protections[0];
    expect(held.intervals).toEqual([{ lo: 10, hi: 20 }]);
    s = action(s, { t: 'set-range-mode', granularity: 'bucket', bucketWidth: 100 });
    expect(s.rangeLocks.granularity).toBe('bucket');
    expect(s.rangeLocks.protections[0].intervals).toEqual([{ lo: 10, hi: 20 }]); // 快照不变
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 端点语义：恰在 r 插入不冲突；恰在 l 插入冲突
// ---------------------------------------------------------------------------

describe('半开端点语义', () => {
  it('几何判定：[10,20) 与 [20,21) 不相接交叠；与 [10,11) 交叠', () => {
    expect(intervalsOverlap({ lo: 10, hi: 20 }, pointInterval(20))).toBe(false);
    expect(intervalsOverlap({ lo: 10, hi: 20 }, pointInterval(10))).toBe(true);
    expect(intervalsOverlap({ lo: 10, hi: 20 }, { lo: 19, hi: 20 })).toBe(true);
  });

  it('空表扫描 + 恰在 r=20 插入：插入立即成功并提交；第二次扫描仍不含 20', () => {
    let s = lab();
    s = add(s, 'sc', 'BEGIN\nSCAN 10 20 -> a\nSCAN 10 20 -> b\nCOMMIT', '扫描方');
    s = add(s, 'ir', 'BEGIN\nINSERT 20 = 200\nCOMMIT', '右端点插入方');
    s = steps(s, 'sc', 2); // BEGIN + SCAN [10,20) 空
    s = steps(s, 'ir', 2); // BEGIN + INSERT 20 → 无冲突，同一指令内完成私有写
    expect(execOf(s, 'ir').writeSet['20']?.value).toBe(200);
    expect(rangeWaitEvents(s, 'ir')).toHaveLength(0);
    s = step(s, 'ir'); // COMMIT
    expect(s.values['20']).toBe(200);
    s = step(s, 'sc'); // 第二次 SCAN（复用保护）
    const scanB = s.scanResults[1];
    expect(scanB.keys).toEqual([]);
    expect(scanB.entries).toEqual([]);
    s = step(s, 'sc'); // COMMIT
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });

  it('恰在 l=300 插入：与 [300,400) 真实冲突，等待扫描方提交后才插入', () => {
    let s = lab();
    s = add(s, 'sc', 'BEGIN\nSCAN 300 400 -> a\nSCAN 300 400 -> b\nCOMMIT', '左端点扫描方');
    s = add(s, 'il', 'BEGIN\nINSERT 300 = 3000\nCOMMIT', '左端点插入方');
    s = steps(s, 'sc', 2);
    s = steps(s, 'il', 2); // INSERT 300 阻塞
    const il = execOf(s, 'il');
    expect(il.status).toBe('waiting');
    const rq = rangeWaitFor(s, 'il')!;
    expect(rq.edges.some((e) => e.scope === 'real' && e.geometry && e.geometry.lo === 300)).toBe(true);
    s = step(s, 'sc'); // 第二次扫描仍空
    expect(s.scanResults[1].keys).toEqual([]);
    s = step(s, 'sc'); // COMMIT 唤醒
    expect(execOf(s, 'il').status).toBe('running');
    s = steps(s, 'il', 2); // 完成 INSERT + COMMIT
    expect(s.values['300']).toBe(3000);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 失败指令语义：保持 PC、给可改脚本说明、绝不静默转换
// ---------------------------------------------------------------------------

describe('INSERT/DELETE 前置条件失败', () => {
  it('INSERT 已存在键：指令失败停在 PC，不写私有集、不改表，保护保留；改脚本中止重启后 PUT 成功', () => {
    let s = lab({ '1': 5 });
    s = add(s, 'dup', 'BEGIN\nINSERT 1 = 9\nCOMMIT', '重复插入');
    s = step(s, 'dup'); // BEGIN
    s = step(s, 'dup'); // INSERT → 失败
    const e = execOf(s, 'dup');
    expect(s.lastOutcome?.ok).toBe(false);
    expect(s.lastOutcome?.kind).toBe('error');
    expect(e.pc).toBe(1); // 仍停在 INSERT
    expect(e.instructionError?.instrIndex).toBe(1);
    expect(e.writeSet['1']).toBeUndefined();
    expect(s.values['1']).toBe(5);
    expect(s.trajectory.some((t) => t.kind === 'instr-rejected' && t.sessionId === 'dup')).toBe(true);
    // 失败指令已取得的 X [1,2) 保护仍按 2PL 持有
    expect(s.rangeLocks.protections.some((p) => p.execId === e.execId && p.target.kind === 'insert')).toBe(true);
    const msg = s.lastOutcome && 'message' in s.lastOutcome ? s.lastOutcome.message : '';
    expect(msg).toContain('INSERT 失败');
    expect(msg).toContain('重新启动');
    expect(msg).toContain('PUT');

    // 编辑脚本为 PUT → 主动中止 → 重启 → 新执行使用新脚本成功
    s = action(s, { t: 'edit-script', sessionId: 'dup', text: 'BEGIN\nPUT 1 = 9\nCOMMIT' });
    s = action(s, { t: 'abort', sessionId: 'dup' });
    expect(execOf(s, 'dup').status).toBe('aborted');
    expect(s.rangeLocks.protections).toEqual([]); // 中止释放全套范围保护
    s = action(s, { t: 'restart', sessionId: 'dup' });
    s = steps(s, 'dup', 3); // BEGIN / PUT / COMMIT
    expect(execOf(s, 'dup').status).toBe('committed');
    expect(s.values['1']).toBe(9);
  });

  it('DELETE 缺失键：失败停 PC、不产生墓碑、提示改脚本', () => {
    let s = lab();
    s = add(s, 'd', 'BEGIN\nDELETE 999\n', '删不存在');
    s = steps(s, 'd', 2);
    const e = execOf(s, 'd');
    expect(s.lastOutcome?.kind).toBe('error');
    expect(e.pc).toBe(1);
    expect(e.writeSet['999']).toBeUndefined();
    expect(s.trajectory.some((t) => t.kind === 'instr-rejected' && t.key === 999)).toBe(true);
    const msg = s.lastOutcome && 'message' in s.lastOutcome ? s.lastOutcome.message : '';
    expect(msg).toContain('DELETE 失败');
  });

  it('DELETE 存在键写私有墓碑；同事务 SCAN 立即看不到被删键；COMMIT 真正删除', () => {
    let s = lab({ '15': 150 });
    s = add(s, 'dt', 'BEGIN\nDELETE 15\nSCAN 10 20 -> s\nCOMMIT', '删除后扫描');
    s = steps(s, 'dt', 3); // BEGIN / DELETE / SCAN
    const e = execOf(s, 'dt');
    expect(e.writeSet['15']).toMatchObject({ op: 'delete', value: 0 });
    const scan = s.scanResults[0];
    expect(scan.keys).toEqual([]); // 私有墓碑覆盖已提交值 150
    expect(scan.privateOverlay).toContainEqual({ key: 15, op: 'delete', value: 0 });
    s = step(s, 'dt'); // COMMIT
    expect(s.values['15']).toBeUndefined();
    const c = s.commits[0];
    expect(c.writes[0]).toMatchObject({ key: 15, from: 150, to: null, op: 'delete' });
    expect(s.provenance['15'][0]).toMatchObject({ previous: 150, deleted: true });
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });

  it('先 DELETE 已提交键再 INSERT 同键：私有删除被插入覆盖，提交为新值', () => {
    let s = lab({ '15': 150 });
    s = add(s, 'di', 'BEGIN\nDELETE 15\nINSERT 15 = 7\nCOMMIT', '删后插');
    s = steps(s, 'di', 4);
    expect(s.values['15']).toBe(7);
    expect(s.commits[0].writes[0]).toMatchObject({ key: 15, from: 150, to: 7, op: 'insert' });
  });

  it('SCAN 结果叠加本事务私有插入（读自己的写），且扫描内插入走同事务范围升级', () => {
    let s = lab();
    s = add(s, 'rw', 'BEGIN\nSCAN 10 20 -> s0\nINSERT 15 = 5\nSCAN 10 20 -> s1\nCOMMIT', '扫描自写');
    s = steps(s, 'rw', 2); // BEGIN + SCAN0 空
    s = step(s, 'rw'); // INSERT 15：与自己的 S 谓词重叠 → 升级/可重入立即授予
    const e = execOf(s, 'rw');
    expect(e.writeSet['15']?.value).toBe(5);
    expect(s.trajectory.some((t) => t.sessionId === 'rw' && t.kind === 'lock-upgrade-granted')).toBe(true);
    // 持有 S 谓词保护 + X 点保护两组
    const myProts = s.rangeLocks.protections.filter((p) => p.execId === e.execId);
    expect(myProts.some((p) => p.mode === 'S' && p.intervals[0].lo === 10)).toBe(true);
    expect(myProts.some((p) => p.mode === 'X' && p.intervals[0].lo === 15)).toBe(true);
    s = step(s, 'rw'); // SCAN1 复用 S 保护 → 看到自写 15=5
    expect(s.scanResults[1].entries).toEqual([{ key: 15, value: 5 }]);
    s = step(s, 'rw'); // COMMIT
    expect(s.values['15']).toBe(5);
    expect(s.rangeLocks.protections).toEqual([]);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 两个范围升级：同事务重入升级 + 跨事务交叠扫描竞争成环裁决
// ---------------------------------------------------------------------------

describe('范围升级', () => {
  it('两个事务交叠 SCAN 后同时 INSERT 同键形成范围等待环，最年轻者受害，幸存者升级提交', () => {
    let s = lab();
    s = add(s, 'u1', 'BEGIN\nSCAN 10 30 -> a\nINSERT 25 = 1\nCOMMIT', '升级A');
    s = add(s, 'u2', 'BEGIN\nSCAN 20 40 -> b\nINSERT 25 = 2\nCOMMIT', '升级B');
    s = steps(s, 'u1', 2); // A 持 S [10,30)
    s = steps(s, 'u2', 2); // B 持 S [20,40)（S-S 共存）
    s = step(s, 'u1'); // A INSERT 25 → 与 B 的 S 冲突，升级申请排队
    const u1 = execOf(s, 'u1');
    expect(u1.status).toBe('waiting');
    const rqA = rangeWaitFor(s, 'u1')!;
    expect(rqA.isUpgrade).toBe(true);
    expect(rqA.edges.some((e) => e.toExecId === execOf(s, 'u2').execId && e.scope === 'real')).toBe(true);

    s = step(s, 'u2'); // B INSERT 25 → 成环 → B 受害中止
    expect(s.lastOutcome?.kind).toBe('aborted');
    const u2 = execOf(s, 'u2');
    expect(u2.status).toBe('aborted');
    expect(u2.abortReason).toContain('deadlock-victim');
    const cycleEv = s.trajectory.find((t) => t.kind === 'cycle-detected')!;
    const cycles = (cycleEv.data as { cycles: number[][] }).cycles;
    const ids = new Set(cycles.flat());
    expect(ids.has(u1.execId)).toBe(true);
    expect(ids.has(u2.execId)).toBe(true);

    // A 的升级被唤醒为 X 点保护，原 S 谓词保护保留
    const u1After = execOf(s, 'u1');
    expect(u1After.status).toBe('running');
    const aProts = s.rangeLocks.protections.filter((p) => p.execId === u1After.execId);
    expect(aProts.some((p) => p.mode === 'S' && p.target.kind === 'scan')).toBe(true);
    expect(aProts.some((p) => p.mode === 'X' && p.target.kind === 'insert' && p.intervals[0].lo === 25)).toBe(true);

    s = steps(s, 'u1', 2); // 完成 INSERT + COMMIT
    expect(s.values['25']).toBe(1);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.replayed.abortedExecs).toContain(u2.execId);
    expect(report.replayed.committedExecs).toContain(u1.execId);
  });

  it('wait-die 策略下范围申请按开始戳当场裁决（新事务遇老阻挡者中止）', () => {
    let s = lab({}, 'wait-die');
    s = add(s, 'old', 'BEGIN\nSCAN 10 20 -> a\n', '老T');
    s = add(s, 'new', 'BEGIN\nINSERT 15 = 1\n', '新T');
    s = steps(s, 'old', 2); // 老 t=1 持 S [10,20)
    s = steps(s, 'new', 2); // 新 t=2 INSERT 15 → 遇更老阻挡者 → 立即 wait-die 中止
    expect(execOf(s, 'new').status).toBe('aborted');
    expect(execOf(s, 'new').abortReason).toContain('wait-die');
    expect(s.rangeLocks.queue).toEqual([]); // 死亡申请已撤销
    expect(s.rangeLocks.protections.some((p) => p.execId === execOf(s, 'old').execId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 主动中止 / 隔离 / 持久化
// ---------------------------------------------------------------------------

describe('中止释放、跨实验隔离与持久化恢复', () => {
  it('等待中的区间申请被主动中止时整体撤销并释放保护；持有者中止则唤醒等待者', () => {
    let s = lab();
    s = add(s, 't1', T1_SCAN, 'T1');
    s = add(s, 't2', T2_INSERT15, 'T2');
    s = steps(s, 't1', 2);
    s = steps(s, 't2', 2); // t2 区间等待
    expect(s.rangeLocks.queue).toHaveLength(1);

    // 主动中止等待方 t2：申请取消、无残留
    s = action(s, { t: 'abort', sessionId: 't2' });
    expect(execOf(s, 't2').status).toBe('aborted');
    expect(s.rangeLocks.queue).toEqual([]);
    expect(s.rangeLocks.protections.every((p) => p.execId !== execOf(s, 't2').execId)).toBe(true);

    // 主动中止持有方 t1：释放谓词保护（此时无等待者）
    s = action(s, { t: 'abort', sessionId: 't1' });
    expect(execOf(s, 't1').status).toBe('aborted');
    expect(s.rangeLocks.protections).toEqual([]);
    expect(s.scanResults).toHaveLength(1); // 扫描结果作为历史独立留存
  });

  it('MemoryKV 五切片保存/恢复后范围锁与扫描结果一致，且两个实验互不串锁', async () => {
    let a = lab();
    a = add(a, 't1', T1_SCAN, 'T1');
    a = add(a, 't2', T2_INSERT15, 'T2');
    a = steps(a, 't1', 2);
    a = steps(a, 't2', 2); // 丰富中点：t1 持 S 谓词，t2 区间排队

    let b = lab({}, 'deadlock', 'range-test-b');
    b = add(b, 'x', 'BEGIN\nINSERT 7 = 77\nCOMMIT', 'B实验');
    b = steps(b, 'x', 3); // 空表插入成功并提交，无残留锁

    const kv = new MemoryKV();
    await saveExperimentSlices(kv, a, 1);
    await saveExperimentSlices(kv, b, 2);

    const restoredA = await loadExperimentSlices(kv, a.id);
    const restoredB = await loadExperimentSlices(kv, b.id);
    expect(restoredA).not.toBeNull();
    expect(restoredB).not.toBeNull();
    expect(restoredA!.rangeLocks.queue).toHaveLength(1);
    expect(restoredA!.rangeLocks.protections).toHaveLength(1);
    expect(restoredA!.scanResults.map((x) => x.id)).toEqual(a.scanResults.map((x) => x.id));
    // B 实验没有任何范围锁，不被 A 的锁污染
    expect(restoredB!.rangeLocks.protections).toEqual([]);
    expect(restoredB!.rangeLocks.queue).toEqual([]);
    expect(restoredB!.values['7']).toBe(77);

    // 恢复 A 后继续推进 t1：第二次 SCAN（复用保护）→ COMMIT 释放，T2 被 FIFO 唤醒并获得 X 保护
    const contRestored = applyAction(restoredA!, { t: 'step', sessionId: 't1' }); // 第二次 SCAN
    const contOriginal = step(a, 't1');
    expect(contRestored.scanResults.length).toBe(2);
    expect(contOriginal.scanResults.length).toBe(2);
    const r2 = applyAction(contRestored, { t: 'step', sessionId: 't1' }); // t1 COMMIT
    const o2 = step(contOriginal, 't1');
    const t2R = r2.executions[r2.sessions.find((x) => x.id === 't2')!.currentExecId!];
    const t2O = o2.executions[o2.sessions.find((x) => x.id === 't2')!.currentExecId!];
    // t1 的谓词保护已释放；t2 的阻塞 INSERT 已获授予但指令尚未补完（PC 仍在 INSERT）
    expect(t2R.status).toBe('running');
    expect(t2O.status).toBe('running');
    expect(t2R.pc).toBe(1);
    expect(t2O.pc).toBe(1);
    expect(r2.rangeLocks.protections.some((p) => p.execId === t2R.execId && p.mode === 'X')).toBe(true);
    expect(o2.rangeLocks.protections.some((p) => p.execId === t2O.execId && p.mode === 'X')).toBe(true);

    // 两条路径各自把 t2 的 INSERT + COMMIT 走完：保护清空、结果一致
    const r4 = steps(r2, 't2', 2);
    const o4 = steps(o2, 't2', 2);
    expect(r4.rangeLocks.protections).toEqual([]);
    expect(o4.rangeLocks.protections).toEqual([]);
    expect(r4.values['15']).toBe(150);
    expect(o4.values['15']).toBe(150);
  });
});

// ---------------------------------------------------------------------------
// 导出重放：逐键核验而非行数；篡改扫描键值必须被发现
// ---------------------------------------------------------------------------

describe('导出 / 重放的扫描逐键核验', () => {
  it('重放报告包含 scanChecks，全部通过且与快照一致', () => {
    let s = lab();
    s = add(s, 'rw', 'BEGIN\nSCAN 10 20 -> s0\nINSERT 15 = 5\nSCAN 10 20 -> s1\nCOMMIT', 'RW');
    s = steps(s, 'rw', 5);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.scanChecks).toHaveLength(2);
    expect(report.scanChecks.every((c) => c.ok)).toBe(true);
    expect(report.replayed.scanCount).toBe(2);
  });

  it('篡改快照中某次扫描的某个键值/资格后，重放比对必须报差异（不只比行数）', () => {
    let s = lab();
    s = add(s, 'rw', 'BEGIN\nSCAN 10 20 -> s0\nINSERT 15 = 5\nSCAN 10 20 -> s1\nCOMMIT', 'RW');
    s = steps(s, 'rw', 5);
    const bundle = buildExport(s, '2026-12-04T00:00:00.000Z');
    // 篡改第二次扫描结果：把 15=5 改成 15=999，并虚构一个越界键 19
    const tampered = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
    const target = tampered.stateSnapshot.scanResults[1];
    target.entries[0].value = 999;
    target.keys = [15];
    const { report } = replayWithReport(tampered);
    expect(report.consistent).toBe(false);
    expect(report.diffs.some((d) => d.includes('SCAN 谓词结果不一致'))).toBe(true);
  });

  it('verifyScanRecord 能发现保护未覆盖谓词等结构性问题', () => {
    const good = {
      id: 1, eventSeq: 1, execId: 1, sessionId: 'x', instrIndex: 1, line: 2,
      l: 10, r: 20, granularity: 'precise' as const, bucketWidth: 100,
      actualIntervals: [{ lo: 10, hi: 20 }], bucketIndexes: [],
      entries: [{ key: 15, value: 1 }], keys: [15],
      privateOverlay: [], empty: false,
    };
    expect(verifyScanRecord(good).ok).toBe(true);
    const badCoverage = { ...good, id: 2, actualIntervals: [{ lo: 10, hi: 15 }] };
    expect(verifyScanRecord(badCoverage).ok).toBe(false);
    const badKey = { ...good, id: 3, entries: [{ key: 20, value: 1 }], keys: [20] };
    expect(verifyScanRecord(badKey).ok).toBe(false);
  });
});
