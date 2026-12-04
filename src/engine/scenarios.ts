// 教学场景模板：只提供初表、脚本与会话种子；所有等待/死锁/裁决都由引擎实时产生，
// 模板本身不预设任何执行结果，也不硬编码事务编号。

import { applyAction, createExperiment } from './engine';
import type { ExperimentState, PolicyKind, UserAction } from './types';

export interface ScenarioSessionSeed {
  id: string;
  name: string;
  color: string;
  text: string;
}

export interface GuideStep {
  /** 目标会话名（UI 据此高亮建议按钮） */
  session: string;
  action: 'step' | 'abort' | 'restart';
  title: string;
  expect: string;
}

export interface ScenarioTemplate {
  id: string;
  name: string;
  tagline: string;
  policy: PolicyKind;
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
  sessions: ScenarioSessionSeed[];
  guide: GuideStep[];
  /** 教学要点 */
  points: string[];
}

const REVERSE_A_B = {
  initialTable: { '1': 0, '2': 0 },
  keyLabels: { '1': 'A', '2': 'B' },
  jiaText: `BEGIN
GET 1 -> a
PUT 1 = a + 10
GET 2 -> b
PUT 2 = b + 10
COMMIT`,
  yiText: `BEGIN
GET 2 -> b
PUT 2 = b + 20
GET 1 -> a
PUT 1 = a + 20
COMMIT`,
};

export const SCENARIOS: ScenarioTemplate[] = [
  {
    id: 'reverse-deadlock',
    name: '反向 A/B · 等待环检环裁决',
    tagline: '甲先 A 后 B、乙先 B 后 A：真实形成等待环，检环后确定性中止最年轻受害者，再重启重做',
    policy: 'deadlock',
    initialTable: { ...REVERSE_A_B.initialTable },
    keyLabels: { ...REVERSE_A_B.keyLabels },
    sessions: [
      { id: 'jia', name: '学员甲（先改 A 再改 B）', color: '#4f8cff', text: REVERSE_A_B.jiaText },
      { id: 'yi', name: '学员乙（先改 B 再改 A）', color: '#e08a2e', text: REVERSE_A_B.yiText },
    ],
    guide: [
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 BEGIN', expect: '执行 #1，开始戳 t=1' },
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 GET A', expect: 'S(A) 授予，读到初值 0，a=0（来源：初表）' },
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 PUT A=a+10', expect: 'S→X 升级成功，私有写集 A=10，表仍为 0' },
      { session: '学员乙（先改 B 再改 A）', action: 'step', title: '乙 · 单步 BEGIN', expect: '执行 #2，开始戳 t=2（更年轻）' },
      { session: '学员乙（先改 B 再改 A）', action: 'step', title: '乙 · 单步 GET B', expect: 'S(B) 授予，b=0' },
      { session: '学员乙（先改 B 再改 A）', action: 'step', title: '乙 · 单步 PUT B=b+20', expect: '升级 X(B)，私有 B=20' },
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 GET B', expect: '甲等乙的 X(B)：老 t=1 可等新 t=2，出现第一条等待边 甲→乙' },
      { session: '学员乙（先改 B 再改 A）', action: 'step', title: '乙 · 单步 GET A', expect: '乙等甲的 X(A)，环 甲↔乙 形成；检环裁决最年轻者乙(#2)受害中止；甲的 GET B 被 FIFO 唤醒' },
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 GET B（继续原指令）', expect: '锁已持有，读到已提交 B=0（乙的私有 B=20 已随中止丢弃），b=0' },
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 PUT B=b+10', expect: '升级 X(B)，私有 B=10' },
      { session: '学员甲（先改 A 再改 B）', action: 'step', title: '甲 · 单步 COMMIT', expect: '提交 #1：A=10、B=10 原子落表，释放 A/B 锁' },
      { session: '学员乙（先改 B 再改 A）', action: 'restart', title: '乙 · 重新启动', expect: '新执行 #3，编号变化但沿用逻辑事务原开始戳 t=2；旧队列事件不推进 #3' },
      { session: '学员乙（先改 B 再改 A）', action: 'step', title: '乙 · 连续单步完 5 条指令', expect: '重读已提交 A=10、B=10，计算后提交 #2：A=30、B=30' },
    ],
    points: [
      '等待关系由真实锁申请实时构造，包含持锁冲突边与 FIFO 队列前序边，不是预画死锁图。',
      '受害者由稳定规则选出（环上最年轻开始戳，同戳取最大执行号），学员不能先指定谁输。',
      '被中止事务中止前的已执行工作（读 B、私有 B=20）在面板中可见且被丢弃；幸存者阻塞指令不越过、释放后继续。',
    ],
  },
  {
    id: 'reverse-waitdie',
    name: '反向 A/B · Wait-Die 年龄裁决',
    tagline: '同样的反向时序，改用开始戳 wait-die：老等新、新遇老即死，产生与检环不同的重做轨迹',
    policy: 'wait-die',
    initialTable: { ...REVERSE_A_B.initialTable },
    keyLabels: { ...REVERSE_A_B.keyLabels },
    sessions: [
      { id: 'jia', name: '学员甲（老事务 t=1）', color: '#4f8cff', text: REVERSE_A_B.jiaText },
      { id: 'yi', name: '学员乙（新事务 t=2）', color: '#e08a2e', text: REVERSE_A_B.yiText },
    ],
    guide: [
      { session: '学员甲（老事务 t=1）', action: 'step', title: '甲 依次单步 BEGIN/GET A/PUT A', expect: '甲持有 X(A)，私有 A=10，t=1' },
      { session: '学员乙（新事务 t=2）', action: 'step', title: '乙 依次单步 BEGIN/GET B/PUT B', expect: '乙持有 X(B)，私有 B=20，t=2' },
      { session: '学员甲（老事务 t=1）', action: 'step', title: '甲 · GET B', expect: '年龄比较 t=1 < t=2：老事务可等新事务，甲进入队列（不中止）' },
      { session: '学员乙（新事务 t=2）', action: 'step', title: '乙 · GET A', expect: '年龄比较 t=2 > 阻挡者甲 t=1：新事务立即 wait-die 中止；乙的 X(B) 释放，甲的 GET B 唤醒' },
      { session: '学员甲（老事务 t=1）', action: 'step', title: '甲 继续单步 GET B/PUT B/COMMIT', expect: '甲读 B=0 → 私有 B=10 → 提交 #1：A=10,B=10' },
      { session: '学员乙（新事务 t=2）', action: 'restart', title: '乙 · 重新启动', expect: '新执行 #3 仍沿用 t=2（仍比甲旧提交晚，但年龄戳不变）' },
      { session: '学员乙（新事务 t=2）', action: 'step', title: '乙 单步走完脚本', expect: '基于甲的提交重读 A=10/B=10，最终提交 A=30,B=30；轨迹中留下 waitdie-decision 年龄比较记录' },
    ],
    points: [
      '每次阻塞都记录请求者与全部阻挡者的开始戳比较，UI 可查看具体数字。',
      'wait-die 下等待边始终从老戳指向新戳，结构上不可能成环。',
      '与检环模板对比：裁决事件类型、受害者理由、重启时机与轨迹不同，但最终重放结果可一致或因时序不同而不同。',
    ],
  },
  {
    id: 'acyclic-wait-manual-abort',
    name: '无环单向等待 · 主动提前回退',
    tagline: '只有新事务等待老事务的无环时序；可观察纯等待与 FIFO 唤醒，也可在等待时主动中止制造不同重做',
    policy: 'deadlock',
    initialTable: { '1': 100, '2': 0 },
    keyLabels: { '1': 'A', '2': 'B' },
    sessions: [
      {
        id: 'old',
        name: 'T老（先锁 A，t=1）',
        color: '#4f8cff',
        text: `BEGIN
GET 1 -> x
PUT 1 = x + 5
COMMIT`,
      },
      {
        id: 'new',
        name: 'T新（先做 B 再等 A，t=2）',
        color: '#3aa76d',
        text: `BEGIN
GET 2 -> z
PUT 2 = z + 7
GET 1 -> y
PUT 1 = y + 2
COMMIT`,
      },
    ],
    guide: [
      { session: 'T老（先锁 A，t=1）', action: 'step', title: 'T老 单步 BEGIN/GET A/PUT A', expect: '老事务持有 X(A)，私有 A=105，尚未提交' },
      { session: 'T新（先做 B 再等 A，t=2）', action: 'step', title: 'T新 单步 BEGIN/GET B/PUT B', expect: 'T新持有 X(B)，私有 B=7（等待前已完成的工作会保留在同一执行）' },
      { session: 'T新（先做 B 再等 A，t=2）', action: 'step', title: 'T新 · GET A', expect: '唯一等待边 T新→T老（键 A 持锁冲突），无环；T新 PC 停在 GET A' },
      { session: 'T老（先锁 A，t=1）', action: 'step', title: 'T老 · COMMIT', expect: '提交 #1：A=105；释放 X(A)，T新的 GET A 获 S(A) 唤醒（仍需再点一次单步执行读）' },
      { session: 'T新（先做 B 再等 A，t=2）', action: 'step', title: 'T新 · GET A（继续）', expect: '读到 A=105，来源=提交 #1（T老），y=105' },
      { session: 'T新（先做 B 再等 A，t=2）', action: 'step', title: 'T新 · PUT A=y+2 / COMMIT', expect: 'A=107；连同私有 B=7 一起原子提交 #2' },
      // ——  alternative branch: reload this template and instead use manual abort ——
      { session: 'T新（先做 B 再等 A，t=2）', action: 'abort', title: '（换一次实验）T新等待时点「主动中止」', expect: '提前回退：T新 #2 中止，私有 B=7 丢弃，无环也不等待；T老随后提交' },
      { session: 'T新（先做 B 再等 A，t=2）', action: 'restart', title: 'T新 · 重新启动', expect: '新执行 #3 沿用 t=2，从头重做；若 T老已提交 A=105，则新执行读到 105' },
    ],
    points: [
      '无环时序下系统不会谎报死锁；存在等待但无可运行会话推进时，界面明确显示等待而非“成功”。',
      '等待中的执行保留此前已完成的私有工作（如 B=7），被中止时这些工作在“中止前工作”中可见但不生效。',
      '手动主动中止是“避免等待的提前回退”，与检环受害 / wait-die 产生不同的重做次序与提交溯源。',
    ],
  },
  {
    id: 'feature-lab',
    name: '特性实验台（读自写/双升级/多键/缺失拒绝）',
    tagline: '集中覆盖读自写、同键双升级队列、多键原子提交、缺失值加法拒绝、重复提交防护',
    policy: 'deadlock',
    initialTable: { '1': 5, '2': 50, '3': 999 },
    keyLabels: { '1': 'K1', '2': 'K2', '3': 'K3' },
    sessions: [
      {
        id: 'reader',
        name: '读自写与多键提交',
        color: '#4f8cff',
        text: `BEGIN
GET 1 -> a
PUT 1 = a + 100
GET 1 -> a2
PUT 2 = a2 + 1
PUT 3 = 7
COMMIT`,
      },
      {
        id: 'upgrader',
        name: '双升级竞争',
        color: '#a05cf0',
        text: `BEGIN
GET 1 -> x
GET 1 -> x2
PUT 1 = x + 1
COMMIT`,
      },
      {
        id: 'missing',
        name: '缺失值加法被拒',
        color: '#d9576b',
        text: `BEGIN
GET 99999 -> ghost
PUT 1 = ghost + 1
ABORT`,
      },
    ],
    guide: [
      { session: '读自写与多键提交', action: 'step', title: 'reader 逐步单步', expect: '第二次 GET K1 命中自写（a2=105）；PUT K2/K3 入私有集；COMMIT 一次提交 K1=105,K2=51,K3=7' },
      { session: '双升级竞争', action: 'step', title: 'upgrader 与 reader 交叉', expect: '两者都先持 S(K1)；后到的升级按 FIFO 排队并保留 S，边包含队列前序依赖' },
      { session: '缺失值加法被拒', action: 'step', title: 'missing 走到 PUT', expect: 'GET 99999 得到缺失值；PUT 1=ghost+1 被拒绝并提示缺失不能当 0；PC 停住，可 ABORT' },
    ],
    points: [
      'GET 先查私有写集，读自己的未提交写。',
      '两个事务同时持有 S 后各自升级 X：升级请求排队，队列依赖边与持锁边同时可见。',
      '不存在的键返回独立缺失值；缺失参与加法被引擎拒绝而非按 0 计算。',
      'COMMIT 一次性原子采用整个私有写集；对已提交执行再次单步 COMMIT 只得到 noop。',
    ],
  },
];

export function getScenario(id: string): ScenarioTemplate | undefined {
  return SCENARIOS.find((x) => x.id === id);
}

/** 由模板构造一个已播种会话的全新实验状态（动作进入 actionLog，可完整重放） */
export function createStateFromScenario(tpl: ScenarioTemplate, experimentId?: string): ExperimentState {
  const id = experimentId ?? `exp-${tpl.id}`;
  let s = createExperiment({
    id,
    name: tpl.name,
    templateId: tpl.id,
    policy: tpl.policy,
    initialTable: tpl.initialTable,
    keyLabels: tpl.keyLabels,
  });
  for (const seed of tpl.sessions) {
    const action: UserAction = { t: 'create-session', id: seed.id, name: seed.name, text: seed.text, color: seed.color };
    s = applyAction(s, action);
  }
  return s;
}

/** 生成模板引导对应的标准操作序列（供测试与“自动演示脚本”使用；不自动在 UI 执行） */
export function scenarioScriptedActions(tpl: ScenarioTemplate): UserAction[] {
  // 仅返回建会话与策略动作；运行时序由测试/用户按 guide 驱动。
  const actions: UserAction[] = [];
  for (const seed of tpl.sessions) {
    actions.push({ t: 'create-session', id: seed.id, name: seed.name, text: seed.text, color: seed.color });
  }
  return actions;
}
