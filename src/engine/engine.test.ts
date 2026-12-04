// 引擎核心场景测试：全部题目要求的时序与边界行为。
// 运行：npm test（vitest run）

import { describe, expect, it } from 'vitest';
import { applyAction, deliverWakeToken } from './engine';
import { createStateFromScenario, getScenario } from './scenarios';
import { buildExport, parseExportJson, replayWithReport } from './replay';
import { parseScript } from './script';
import { MemoryKV } from '../persistence/kv';
import { loadExperimentSlices, saveExperimentSlices } from '../persistence/idb';
import type { ExperimentState, UserAction } from './types';

function step(s: ExperimentState, sessionId: string): ExperimentState {
  return applyAction(s, { t: 'step', sessionId });
}

function act(s: ExperimentState, action: UserAction): ExperimentState {
  return applyAction(s, action);
}

function seed(tplId: string): ExperimentState {
  return createStateFromScenario(getScenario(tplId)!);
}

function execOf(s: ExperimentState, sid: string) {
  const session = s.sessions.find((x) => x.id === sid)!;
  return s.executions[session.currentExecId!];
}

function steps(s: ExperimentState, sid: string, n: number): ExperimentState {
  for (let i = 0; i < n; i++) s = step(s, sid);
  return s;
}

function exportAndReplay(s: ExperimentState) {
  const bundle = buildExport(s, '2026-12-04T00:00:00.000Z');
  const text = JSON.stringify(bundle);
  const parsed = parseExportJson(text);
  return replayWithReport(parsed);
}

// ---------------------------------------------------------------------------
// DSL 与精确整数
// ---------------------------------------------------------------------------

describe('DSL 解析与安全整数', () => {
  it('解析标准脚本并保留行号', () => {
    const p = parseScript('BEGIN\nGET 1 -> a\nPUT 1 = a + 10\nPUT 2 = 42\nCOMMIT\n');
    expect(p.errors).toEqual([]);
    expect(p.instructions.map((i) => i.kind)).toEqual(['BEGIN', 'GET', 'PUT', 'PUT', 'COMMIT']);
    expect(p.instructions[2].expr).toEqual({ kind: 'add', varName: 'a', delta: 10 });
    expect(p.instructions[3].expr).toEqual({ kind: 'lit', value: 42 });
    expect(p.instructions[1].line).toBe(2);
  });

  it('拒绝超出安全范围的字面值与键', () => {
    expect(parseScript(`PUT 1 = 9007199254740992`).errors.length).toBeGreaterThan(0);
    expect(parseScript(`GET 9007199254740992 -> x`).errors.length).toBeGreaterThan(0);
    expect(parseScript(`PUT 1 = a + 9007199254740992`).errors.length).toBeGreaterThan(0);
  });

  it('识别语法错误而不是静默接受', () => {
    const p = parseScript('FOOBAR\nGET 1 a b');
    expect(p.errors.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 基础事务语义
// ---------------------------------------------------------------------------

describe('基础事务：锁、提交、溯源、重复提交', () => {
  it('GET 读已提交值并记录来源；COMMIT 原子落表并释放锁', () => {
    let s = seed('feature-lab');
    // 用一个简单的内联会话
    s = act(s, { t: 'create-session', id: 'basic', name: '基础', text: 'BEGIN\nGET 1 -> a\nPUT 1 = a + 1\nCOMMIT' });
    s = step(s, 'basic'); // BEGIN
    expect(s.lastOutcome?.kind).toBe('executed');
    s = step(s, 'basic'); // GET 1 (初值 5)
    const e = execOf(s, 'basic');
    expect(e.locals.a.value).toEqual({ kind: 'int', value: 5 });
    expect(e.locals.a.source?.kind).toBe('initial');
    s = step(s, 'basic'); // PUT
    expect(execOf(s, 'basic').writeSet['1'].value).toBe(6);
    expect(s.values['1']).toBe(5); // 私有写未生效
    s = step(s, 'basic'); // COMMIT
    expect(s.lastOutcome?.kind).toBe('committed');
    expect(s.values['1']).toBe(6);
    expect(s.commitSeq).toBe(1);
    expect(s.provenance['1'][0]).toMatchObject({ commitSeq: 1, previous: 5, value: 6 });
    // 锁已释放
    expect(s.locks['1'].holders).toEqual([]);
    expect(s.locks['1'].queue).toEqual([]);

    // 重复点击提交（再单步已完成执行）→ noop，不产生第二次提交
    const commitsBefore = s.commits.length;
    s = step(s, 'basic');
    expect(s.lastOutcome?.ok).toBe(false);
    expect(s.lastOutcome?.kind).toBe('noop');
    expect(s.commits.length).toBe(commitsBefore);
    expect(s.values['1']).toBe(6);
  });

  it('读自己的写（read-your-writes）', () => {
    let s = act(
      createStateFromScenario(getScenario('feature-lab')!),
      { t: 'create-session', id: 'ryw', name: '自写读', text: 'BEGIN\nGET 1 -> a\nPUT 1 = a + 10\nGET 1 -> b\nCOMMIT' },
    );
    s = steps(s, 'ryw', 3); // BEGIN GET PUT
    s = step(s, 'ryw'); // 第二次 GET
    const e = execOf(s, 'ryw');
    expect(e.locals.b.value).toEqual({ kind: 'int', value: 15 }); // 初值 5 + 10
    expect(e.locals.b.source?.kind).toBe('self');
    expect(s.trajectory.some((t) => t.kind === 'get-self')).toBe(true);
  });

  it('不存在的键返回独立缺失值；缺失参与加法被拒绝且 PC 不前进', () => {
    let s = act(
      createStateFromScenario(getScenario('feature-lab')!),
      { t: 'create-session', id: 'miss', name: '缺失', text: 'BEGIN\nGET 99999 -> ghost\nPUT 1 = ghost + 1\nABORT' },
    );
    s = step(s, 'miss'); // BEGIN
    s = step(s, 'miss'); // GET 不存在
    const e1 = execOf(s, 'miss');
    expect(e1.locals.ghost.value).toEqual({ kind: 'missing' });
    expect(e1.locals.ghost.source?.kind).toBe('missing');
    s = step(s, 'miss'); // PUT 应被拒绝
    expect(s.lastOutcome?.ok).toBe(false);
    expect(s.lastOutcome?.kind).toBe('error');
    expect(s.lastOutcome && 'message' in s.lastOutcome && s.lastOutcome.message).toContain('缺失');
    const e2 = execOf(s, 'miss');
    expect(e2.pc).toBe(2); // 仍停在 PUT（下标 2）
    expect(e2.writeSet['1']).toBeUndefined();
    expect(s.values['1']).toBe(5);
    // 仍可执行脚本中的 ABORT？PC 停在 PUT，无法越过；用主动中止
    s = act(s, { t: 'abort', sessionId: 'miss' });
    expect(s.lastOutcome?.kind).toBe('aborted');
    expect(s.values['1']).toBe(5); // 回退不改别人/初表值
  });

  it('精确安全范围：加法溢出被拒绝', () => {
    let s = createStateFromScenario(getScenario('feature-lab')!);
    s.initialTable['7'] = Number.MAX_SAFE_INTEGER;
    s.values['7'] = Number.MAX_SAFE_INTEGER;
    s = act(s, { t: 'create-session', id: 'overflow', name: '溢出', text: 'BEGIN\nGET 7 -> big\nPUT 7 = big + 1\nABORT' });
    s = steps(s, 'overflow', 3);
    expect(s.lastOutcome?.ok).toBe(false);
    expect(s.lastOutcome && 'message' in s.lastOutcome && s.lastOutcome.message).toContain('安全范围');
  });

  it('S 锁共存、X 锁互斥', () => {
    let s = seed('feature-lab');
    s = act(s, { t: 'create-session', id: 'r1', name: 'R1', text: 'BEGIN\nGET 1 -> a\n' });
    s = act(s, { t: 'create-session', id: 'r2', name: 'R2', text: 'BEGIN\nGET 1 -> b\n' });
    s = act(s, { t: 'create-session', id: 'w1', name: 'W1', text: 'BEGIN\nPUT 1 = 9\n' });
    s = steps(s, 'r1', 2); // BEGIN + GET S(1)
    s = steps(s, 'r2', 2); // BEGIN + GET S(1) → 共存
    expect(s.locks['1'].holders.map((h) => h.mode).sort()).toEqual(['S', 'S']);
    s = steps(s, 'w1', 2); // BEGIN + PUT X(1) → 冲突排队
    const w = execOf(s, 'w1');
    expect(w.status).toBe('waiting');
    expect(s.locks['1'].queue).toHaveLength(1);
    expect(s.locks['1'].queue[0].mode).toBe('X');
  });
});

// ---------------------------------------------------------------------------
// FIFO 队列与队列依赖边
// ---------------------------------------------------------------------------

describe('FIFO 等待队列与队列顺序依赖', () => {
  it('队首阻塞时后续请求不插队；依赖边包含前面的队列请求', () => {
    let s = act(
      createStateFromScenario(getScenario('feature-lab')!),
      { t: 'create-session', id: 'ta', name: 'Ta', text: 'BEGIN\nPUT 1 = 1\nCOMMIT' },
    );
    s = act(s, { t: 'create-session', id: 'tb', name: 'Tb', text: 'BEGIN\nGET 1 -> b\n' });
    s = act(s, { t: 'create-session', id: 'tc', name: 'Tc', text: 'BEGIN\nGET 1 -> c\n' });
    s = steps(s, 'ta', 2); // 持有 X(1)
    s = steps(s, 'tb', 2); // GET 排队 qB
    s = steps(s, 'tc', 2); // GET 排队 qC
    const lock = s.locks['1'];
    expect(lock.queue.map((q) => q.execId)).toHaveLength(2);
    const [qB, qC] = lock.queue;
    const edgeToB = qC.edges.find((e) => e.toExecId === qB.execId && e.reason === 'queue-order');
    expect(edgeToB).toBeTruthy();
    const edgeToA = qC.edges.find((e) => e.toExecId === execOf(s, 'ta').execId && e.reason === 'holder-conflict');
    expect(edgeToA).toBeTruthy();

    // Ta 提交 → 依次唤醒 qB、qC（S 之间兼容）
    s = step(s, 'ta'); // COMMIT
    expect(s.values['1']).toBe(1);
    expect(s.locks['1'].queue).toEqual([]);
    const grantKinds = s.trajectory.filter((t) => t.kind === 'wait-granted').map((t) => t.execId);
    expect(grantKinds).toEqual([qB.execId, qC.execId]); // FIFO 授予顺序
    expect(execOf(s, 'tb').status).toBe('running');
    expect(execOf(s, 'tc').status).toBe('running');
    // 阻塞指令仍在 PC=1（GET 尚未执行读）
    expect(execOf(s, 'tb').pc).toBe(1);
    expect(execOf(s, 'tc').pc).toBe(1);

    // 再单步完成两个 GET，读到的都是 Ta 提交的 1
    s = step(s, 'tb');
    s = step(s, 'tc');
    expect(execOf(s, 'tb').locals.b.value).toEqual({ kind: 'int', value: 1 });
    expect(execOf(s, 'tc').locals.c.value).toEqual({ kind: 'int', value: 1 });
  });
});

// ---------------------------------------------------------------------------
// 双升级 + 检环受害者
// ---------------------------------------------------------------------------

describe('双升级竞争', () => {
  it('两个 S 持有者同时升级形成环，检环中止最年轻者，幸存者升级继续', () => {
    let s = act(
      createStateFromScenario(getScenario('feature-lab')!),
      { t: 'create-session', id: 'u1', name: 'U1', text: 'BEGIN\nGET 1 -> a\nPUT 1 = a + 1\nCOMMIT' },
    );
    s = act(s, { t: 'create-session', id: 'u2', name: 'U2', text: 'BEGIN\nGET 1 -> b\nPUT 1 = b + 1\nCOMMIT' });
    s = steps(s, 'u1', 2); // BEGIN + GET S
    s = steps(s, 'u2', 2); // BEGIN + GET S（共存）
    s = step(s, 'u1'); // PUT → 升级被 U2 的 S 阻挡，排队且保留 S
    const u1 = execOf(s, 'u1');
    expect(u1.status).toBe('waiting');
    expect(s.locks['1'].holders.find((h) => h.execId === u1.execId)?.mode).toBe('S'); // 保留共享锁
    s = step(s, 'u2'); // PUT → 升级：既冲突 U1 持 S，又排在 U1 升级之后 → 成环
    expect(s.lastOutcome?.kind).toBe('aborted'); // U2 最年轻 → 受害
    const u2 = execOf(s, 'u2');
    expect(u2.status).toBe('aborted');
    expect(u2.abortReason).toContain('deadlock-victim');
    // U1 的升级被唤醒为 X
    const u1After = execOf(s, 'u1');
    expect(u1After.status).toBe('running');
    expect(s.locks['1'].holders.find((h) => h.execId === u1After.execId)?.mode).toBe('X');
    // U1 继续完成 PUT 与 COMMIT
    s = step(s, 'u1'); // 完成 PUT（锁已在）
    s = step(s, 'u1'); // COMMIT
    expect(s.values['1']).toBe(6); // 初值 5 + 1
    const cycleEvent = s.trajectory.find((t) => t.kind === 'cycle-detected');
    expect(cycleEvent).toBeTruthy();
    expect(s.trajectory.some((t) => t.kind === 'victim-abort')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 主场景一：反向 A/B 死锁环（检环裁决 + 重启重做 + 重放一致）
// ---------------------------------------------------------------------------

describe('反向 A/B 时序 · deadlock 检环', () => {
  function driveReverseDeadlock(): ExperimentState {
    let s = seed('reverse-deadlock');
    const jia = 'jia';
    const yi = 'yi';
    // 甲：BEGIN GET A PUT A
    s = steps(s, jia, 3);
    expect(s.lastOutcome?.kind).toBe('executed');
    // 乙：BEGIN GET B PUT B
    s = steps(s, yi, 3);
    // 甲 GET B → 等待乙 X(B)，暂无环
    s = step(s, jia);
    const jiaE = execOf(s, jia);
    expect(jiaE.status).toBe('waiting');
    expect(jiaE.pc).toBe(3); // GET 2 下标 3，未越过
    let edges = s.locks['2'].queue[0]?.edges ?? [];
    expect(edges.some((e) => e.fromExecId === jiaE.execId && e.toExecId === execOf(s, yi).execId && e.reason === 'holder-conflict')).toBe(true);
    expect(s.trajectory.some((t) => t.kind === 'cycle-detected')).toBe(false);
    // 乙 GET A → 成环 → 乙受害
    s = step(s, yi);
    expect(s.lastOutcome?.kind).toBe('aborted');
    const yiE = execOf(s, yi);
    expect(yiE.status).toBe('aborted');
    expect(yiE.abortReason).toContain('等待环受害者');
    const cycleEv = s.trajectory.find((t) => t.kind === 'cycle-detected')!;
    const cycles = (cycleEv.data as { cycles: number[][] }).cycles;
    expect(cycles.length).toBe(1);
    expect(cycles[0].sort((a, b) => a - b)).toEqual([execOf(s, jia).execId, yiE.execId].sort((a, b) => a - b));
    // 乙中止前的私有工作保留可见但未生效
    expect(yiE.writeSet['2']?.value).toBe(20);
    expect(s.values['2']).toBe(0);
    // 甲的 GET B 已被 FIFO 授予（持 S(B)），仍停在 PC=3
    const jiaAfter = execOf(s, jia);
    expect(jiaAfter.status).toBe('running');
    expect(jiaAfter.pc).toBe(3);
    expect(s.locks['2'].holders.some((h) => h.execId === jiaAfter.execId && h.mode === 'S')).toBe(true);
    expect(s.locks['2'].queue).toEqual([]);

    // 甲继续：GET B（读 0，来源初表）、PUT B=10、COMMIT
    s = step(s, jia);
    expect(execOf(s, jia).locals.b.value).toEqual({ kind: 'int', value: 0 });
    s = step(s, jia);
    expect(execOf(s, jia).writeSet['2']?.value).toBe(10);
    s = step(s, jia);
    expect(s.lastOutcome?.kind).toBe('committed');
    expect(s.values).toMatchObject({ '1': 10, '2': 10 });
    expect(s.commits[0].sessionId).toBe('jia');

    // 乙重启：新执行编号、沿用原开始戳
    const oldYiId = yiE.execId;
    const oldStamp = yiE.startStamp;
    s = act(s, { t: 'restart', sessionId: yi });
    const newYi = execOf(s, yi);
    expect(newYi.execId).not.toBe(oldYiId);
    expect(newYi.startStamp).toBe(oldStamp);
    expect(newYi.restartOf).toBe(oldYiId);
    expect(newYi.status).toBe('ready');
    // 旧执行记录仍在，且其私有写集未被新执行篡改
    expect(s.executions[oldYiId].writeSet['2']?.value).toBe(20);

    // 乙新执行完整走完 6 条指令（BEGIN/GET B/PUT B/GET A/PUT A/COMMIT）
    s = steps(s, yi, 6);
    expect(s.lastOutcome?.kind).toBe('committed');
    expect(s.values).toMatchObject({ '1': 30, '2': 30 });
    expect(s.commits).toHaveLength(2);
    expect(s.provenance['1'].map((p) => [p.commitSeq, p.value])).toEqual([
      [1, 10],
      [2, 30],
    ]);
    expect(s.provenance['2'].map((p) => [p.commitSeq, p.value])).toEqual([
      [1, 10],
      [2, 30],
    ]);
    return s;
  }

  it('完整反向时序产生真实等待环、确定性受害者与正确重做结果', () => {
    const s = driveReverseDeadlock();
    // 导出 → JSON 文本 → 重放，结果必须一致
    const { state: replayed, report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
    expect(report.diffs).toEqual([]);
    expect(replayed.values).toMatchObject({ '1': 30, '2': 30 });
    expect(replayed.commits).toHaveLength(2);
    expect(report.replayed.abortedExecs).toContain(2);
    expect(report.replayed.committedExecs).toEqual([1, 3]);
  });
});

// ---------------------------------------------------------------------------
// 主场景二：Wait-Die 反向时序
// ---------------------------------------------------------------------------

describe('反向 A/B 时序 · wait-die', () => {
  it('老等新、新遇老即中止；年龄比较留痕；重启重做结果一致', () => {
    let s = seed('reverse-waitdie');
    s = steps(s, 'jia', 3); // 老 t=1 持 X(A)
    s = steps(s, 'yi', 3); // 新 t=2 持 X(B)
    s = step(s, 'jia'); // 甲 GET B → 老等新
    const jiaE = execOf(s, 'jia');
    const qJia = s.locks['2'].queue[0];
    expect(qJia).toBeTruthy();
    expect(qJia.ageCheck?.allowedToWait).toBe(true);
    expect(qJia.ageCheck?.requesterStamp).toBe(1);
    expect(qJia.ageCheck?.blockerStamp).toBe(2);

    s = step(s, 'yi'); // 乙 GET A → 新遇老，立即死
    expect(s.lastOutcome?.kind).toBe('aborted');
    const yiE = execOf(s, 'yi');
    expect(yiE.status).toBe('aborted');
    expect(yiE.abortReason).toContain('wait-die');
    const wd = s.trajectory.filter((t) => t.kind === 'waitdie-decision');
    expect(wd.length).toBeGreaterThanOrEqual(2);
    expect(s.trajectory.some((t) => t.kind === 'cycle-detected')).toBe(false); // wait-die 不检环
    // 甲被唤醒
    expect(execOf(s, 'jia').status).toBe('running');
    expect(s.locks['2'].holders.some((h) => h.execId === jiaE.execId && h.mode === 'S')).toBe(true);

    // 甲完成提交
    s = steps(s, 'jia', 3); // GET B / PUT B / COMMIT（PC 停在 GET，需 3 步）
    expect(s.values).toMatchObject({ '1': 10, '2': 10 });
    // 乙重启沿用 t=2 并重做（新执行完整 6 条指令）
    s = act(s, { t: 'restart', sessionId: 'yi' });
    expect(execOf(s, 'yi').startStamp).toBe(2);
    s = steps(s, 'yi', 6);
    expect(s.values).toMatchObject({ '1': 30, '2': 30 });

    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });

  it('wait-die 下所有未决等待边都从老戳指向新戳（结构无环）', () => {
    let s = seed('reverse-waitdie');
    s = steps(s, 'jia', 3);
    s = steps(s, 'yi', 3);
    s = step(s, 'jia'); // 唯一存活等待：老→新
    for (const lock of Object.values(s.locks)) {
      for (const q of lock.queue) {
        const from = s.executions[q.execId].startStamp;
        for (const e of q.edges) {
          const to = s.executions[e.toExecId].startStamp;
          expect(from).toBeLessThanOrEqual(to);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 主场景三：无环单向等待 + 两种处理分支
// ---------------------------------------------------------------------------

describe('无环单向等待时序', () => {
  it('纯等待：新事务等老事务，老提交后 FIFO 唤醒，新事务保留先前私有工作并继续', () => {
    let s = seed('acyclic-wait-manual-abort');
    s = steps(s, 'old', 3); // BEGIN GET A PUT A → 持 X(A) 私有 105
    s = steps(s, 'new', 3); // BEGIN GET B PUT B → 持 X(B) 私有 7
    s = step(s, 'new'); // GET A 阻塞
    const newE = execOf(s, 'new');
    expect(newE.status).toBe('waiting');
    // 脚本 new: 0 BEGIN,1 GET 2,2 PUT 2,3 GET 1,4 PUT 1,5 COMMIT → GET A 下标 3
    expect(newE.pc).toBe(3);
    const edges = s.locks['1'].queue[0].edges;
    expect(edges).toHaveLength(1);
    expect(edges[0].reason).toBe('holder-conflict');
    expect(edges[0].toExecId).toBe(execOf(s, 'old').execId);
    // 无环、无裁决受害者
    expect(s.lastAdjudication).toBeUndefined();
    expect(s.trajectory.some((t) => t.kind === 'cycle-detected')).toBe(false);

    s = step(s, 'old'); // COMMIT → A=105
    expect(s.values['1']).toBe(105);
    expect(s.commits[0].sessionId).toBe('old');
    // 新的 GET A 获唤醒但指令未执行
    expect(execOf(s, 'new').status).toBe('running');
    expect(execOf(s, 'new').pc).toBe(3);
    expect(execOf(s, 'new').writeSet['2']?.value).toBe(7); // 等待前工作保留

    s = step(s, 'new'); // 完成 GET A → 读到老事务提交的 105
    const ne = execOf(s, 'new');
    expect(ne.locals.y.value).toEqual({ kind: 'int', value: 105 });
    expect(ne.locals.y.source).toMatchObject({ kind: 'committed', commitSeq: 1, execId: execOf(s, 'old').execId });
    s = step(s, 'new'); // PUT A = y+2 = 107
    s = step(s, 'new'); // COMMIT（多键提交 A=107,B=7）
    expect(s.lastOutcome?.kind).toBe('committed');
    expect(s.values).toMatchObject({ '1': 107, '2': 7 });
    expect(s.commits).toHaveLength(2);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });

  it('等待时主动中止 → 提前回退 → 重启重做，提交次序与纯等待分支不同', () => {
    // 分支 B：同一模板，T新等待时手动中止
    let s = seed('acyclic-wait-manual-abort');
    s = steps(s, 'old', 3);
    s = steps(s, 'new', 3);
    s = step(s, 'new'); // 等 A
    const newIdBefore = execOf(s, 'new').execId;
    s = act(s, { t: 'abort', sessionId: 'new' }); // 主动中止
    expect(s.lastOutcome?.kind).toBe('aborted');
    const abortedNew = execOf(s, 'new');
    expect(abortedNew.status).toBe('aborted');
    expect(abortedNew.writeSet['2']?.value).toBe(7); // 中止前工作可见
    expect(s.locks['2'].holders).toEqual([]); // X(B) 释放
    expect(s.locks['1'].queue).toEqual([]); // 等待申请撤销

    s = step(s, 'old'); // 老事务提交 A=105
    expect(s.values['1']).toBe(105);

    s = act(s, { t: 'restart', sessionId: 'new' });
    const newE3 = execOf(s, 'new');
    expect(newE3.execId).not.toBe(newIdBefore);
    expect(newE3.startStamp).toBe(2); // 保留原戳
    s = steps(s, 'new', 6); // 新执行完整 6 条（BEGIN..COMMIT）
    expect(s.lastOutcome?.kind).toBe('committed');
    expect(s.values).toMatchObject({ '1': 107, '2': 7 });
    // 提交顺序：老 #1(A)，新执行 #2(A,B)
    expect(s.commits.map((c) => c.sessionId)).toEqual(['old', 'new']);
    expect(s.commits[1].writes.map((w) => [w.key, w.to])).toEqual([
      [1, 107],
      [2, 7],
    ]);
    const { report } = exportAndReplay(s);
    expect(report.consistent).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 脚本中途编辑的快照隔离
// ---------------------------------------------------------------------------

describe('脚本编辑与执行快照', () => {
  it('运行中改脚本只影响下一执行，不篡改已运行指令', () => {
    let s = act(
      createStateFromScenario(getScenario('feature-lab')!),
      { t: 'create-session', id: 'edit', name: '改脚本', text: 'BEGIN\nGET 1 -> a\nPUT 1 = a + 1\nCOMMIT' },
    );
    s = step(s, 'edit'); // BEGIN → 执行 v1
    const e1 = execOf(s, 'edit');
    expect(e1.scriptVersion).toBe(1);
    s = act(s, { t: 'edit-script', sessionId: 'edit', text: 'BEGIN\nGET 1 -> a\nPUT 1 = a + 100\nCOMMIT' });
    const session = s.sessions.find((x) => x.id === 'edit')!;
    expect(session.scriptVersion).toBe(2);
    expect(execOf(s, 'edit').scriptVersion).toBe(1); // 当前执行仍是旧快照
    expect(execOf(s, 'edit').script[2].expr).toEqual({ kind: 'add', varName: 'a', delta: 1 });
    s = steps(s, 'edit', 3); // 走完旧脚本：A=6
    expect(s.values['1']).toBe(6);
    s = act(s, { t: 'restart', sessionId: 'edit' });
    expect(execOf(s, 'edit').scriptVersion).toBe(2); // 新执行用新脚本
    s = steps(s, 'edit', 4); // 新脚本 BEGIN/GET/PUT/COMMIT；GET 读到旧执行已提交的 6
    expect(s.values['1']).toBe(106); // 6 + 100
  });
});

// ---------------------------------------------------------------------------
// 旧执行令牌隔离
// ---------------------------------------------------------------------------

describe('旧队列唤醒 / 旧事件不得推进新执行', () => {
  it('中止重启后，旧执行的唤醒令牌被拒绝并记录 stale-event', () => {
    let s = seed('reverse-deadlock');
    s = steps(s, 'jia', 3);
    s = steps(s, 'yi', 3);
    s = step(s, 'jia'); // 甲等待乙
    s = step(s, 'yi'); // 乙成环受害中止，甲被唤醒
    const oldYiId = s.sessions.find((x) => x.id === 'yi')!.currentExecId!;
    expect(s.executions[oldYiId].status).toBe('aborted');
    s = act(s, { t: 'restart', sessionId: 'yi' });
    const newYiId = execOf(s, 'yi').execId;
    expect(newYiId).not.toBe(oldYiId);

    // 旧执行令牌（execId 已不是会话当前执行）→ 拒绝
    const stale1 = deliverWakeToken(s, { sessionId: 'yi', execId: oldYiId, waitId: 1 });
    expect(stale1.applied).toBe(false);
    expect(stale1.reason).toBe('exec-not-current');
    // 新执行上不存在的等待令牌 → 拒绝
    const stale2 = deliverWakeToken(s, { sessionId: 'yi', execId: newYiId, waitId: 999999 });
    expect(stale2.applied).toBe(false);
    expect(stale2.reason).toBe('request-not-waiting');
    expect(s.trajectory.filter((t) => t.kind === 'stale-event')).toHaveLength(2);
    // 新执行仍停在 ready/pc=0，未被任何旧事件推进
    expect(execOf(s, 'yi').pc).toBe(0);
    expect(execOf(s, 'yi').status).toBe('ready');
  });
});

// ---------------------------------------------------------------------------
// IndexedDB 四切片持久化（用 MemoryKV 验证同一套仓储逻辑）与刷新恢复
// ---------------------------------------------------------------------------

describe('四切片持久化与刷新恢复', () => {
  it('保存后从四个切片拼装恢复，状态与继续推进结果一致', async () => {
    let s = seed('reverse-deadlock');
    s = steps(s, 'jia', 3);
    s = steps(s, 'yi', 3);
    s = step(s, 'jia');
    s = step(s, 'yi'); // 受害者已中止、甲被唤醒 —— 一个内容丰富的中点
    const kv = new MemoryKV();
    await saveExperimentSlices(kv, s, 1234);

    const restored = await loadExperimentSlices(kv, s.id);
    expect(restored).not.toBeNull();
    expect(restored!.values).toEqual(s.values);
    expect(restored!.commitSeq).toBe(s.commitSeq);
    expect(Object.keys(restored!.executions).sort()).toEqual(Object.keys(s.executions).sort());
    expect(restored!.trajectory.length).toBe(s.trajectory.length);
    expect(restored!.actionLog.length).toBe(s.actionLog.length);
    expect(restored!.locks['2'].holders.map((h) => h.execId)).toEqual(s.locks['2'].holders.map((h) => h.execId));
    expect(restored!.executions[2]?.status).toBe('aborted');

    // 恢复后继续推进甲到提交，与原状态继续推进结果相同
    const cont1 = applyAction(restored!, { t: 'step', sessionId: 'jia' });
    const cont2 = applyAction(s, { t: 'step', sessionId: 'jia' });
    expect(cont1.lastOutcome?.kind).toBe(cont2.lastOutcome?.kind);
    // 再走两步到 COMMIT
    let a = cont1;
    let b = cont2;
    for (let i = 0; i < 2; i++) {
      a = applyAction(a, { t: 'step', sessionId: 'jia' });
      b = applyAction(b, { t: 'step', sessionId: 'jia' });
    }
    expect(a.values).toEqual(b.values);
    expect(a.commits.length).toBe(b.commits.length);
  });

  it('MemoryKV 支持实验列表与删除', async () => {
    const kv = new MemoryKV();
    const s1 = createStateFromScenario(getScenario('reverse-deadlock')!, 'exp-1');
    const s2 = createStateFromScenario(getScenario('acyclic-wait-manual-abort')!, 'exp-2');
    await saveExperimentSlices(kv, s1, 1);
    await saveExperimentSlices(kv, s2, 2);
    const { listExperiments, deleteExperimentSlices } = await import('../persistence/idb');
    const list = await listExperiments(kv);
    expect(list.map((m) => m.id)).toEqual(['exp-2', 'exp-1']); // 按 updatedAt 倒序
    await deleteExperimentSlices(kv, 'exp-1');
    expect(await loadExperimentSlices(kv, 'exp-1')).toBeNull();
    expect(await loadExperimentSlices(kv, 'exp-2')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 场景模板完整性
// ---------------------------------------------------------------------------

describe('场景模板', () => {
  it('所有模板均可播种且脚本无解析错误', () => {
    for (const tpl of [getScenario('reverse-deadlock')!, getScenario('reverse-waitdie')!, getScenario('acyclic-wait-manual-abort')!, getScenario('feature-lab')!]) {
      const s = createStateFromScenario(tpl);
      for (const sess of s.sessions) {
        expect(sess.script.length).toBeGreaterThan(0);
      }
      expect(s.sessions.length).toBe(tpl.sessions.length);
    }
  });
});
