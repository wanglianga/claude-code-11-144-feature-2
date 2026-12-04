// 教学场景模板：只提供初表、脚本与会话种子；所有等待/死锁/裁决都由引擎实时产生，
// 模板本身不预设任何执行结果，也不硬编码事务编号。

import { applyAction, createExperiment } from './engine';
import type { ExperimentState, PolicyKind, RangeGranularity, UserAction } from './types';

export interface ScenarioSessionSeed {
  id: string;
  name: string;
  color: string;
  text: string;
}

export interface GuideStep {
  /** 目标会话名（UI 据此高亮建议按钮）；range-mode 步骤可为空 */
  session: string;
  action: 'step' | 'abort' | 'restart' | 'range-mode';
  /** action='range-mode' 时切换到的粒度 */
  rangeMode?: RangeGranularity;
  rangeBucketWidth?: number;
  title: string;
  expect: string;
}

export interface ScenarioTemplate {
  id: string;
  name: string;
  tagline: string;
  policy: PolicyKind;
  /** 载入后设置的范围锁粒度（缺省 precise） */
  rangeMode?: RangeGranularity;
  rangeBucketWidth?: number;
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
  {
    id: 'range-predicate-lock',
    name: '范围谓词锁 · SCAN/INSERT/DELETE 防幻读',
    tagline:
      'T1 扫 [10,20) 空结果并持有真正的范围保护；T2 插 15 必须等待，T3 插 25 在精确区间下先走、在宽 100 桶下被额外挡住；另含端点 r/l 语义与两个范围升级',
    policy: 'deadlock',
    initialTable: {},
    keyLabels: {},
    sessions: [
      {
        id: 't1',
        name: 'T1 · 扫描[10,20)（谓词 S）',
        color: '#4f8cff',
        text: `BEGIN
SCAN 10 20 -> s1
SCAN 10 20 -> s2
COMMIT`,
      },
      {
        id: 't2',
        name: 'T2 · 插入 15（落入[10,20)）',
        color: '#e08a2e',
        text: `BEGIN
INSERT 15 = 150
COMMIT`,
      },
      {
        id: 't3',
        name: 'T3 · 插入 25（与谓词无关）',
        color: '#3aa76d',
        text: `BEGIN
INSERT 25 = 250
COMMIT`,
      },
      {
        id: 'er-scan',
        name: '端点r · 扫描[100,200)',
        color: '#0ea5b7',
        text: `BEGIN
SCAN 100 200 -> er1
SCAN 100 200 -> er2
COMMIT`,
      },
      {
        id: 'er-ins',
        name: '端点r · 恰在 r=200 插入',
        color: '#d9576b',
        text: `BEGIN
INSERT 200 = 2000
COMMIT`,
      },
      {
        id: 'el-scan',
        name: '端点l · 扫描[300,400)',
        color: '#8a6dff',
        text: `BEGIN
SCAN 300 400 -> el1
SCAN 300 400 -> el2
COMMIT`,
      },
      {
        id: 'el-ins',
        name: '端点l · 恰在 l=300 插入',
        color: '#f0a83a',
        text: `BEGIN
INSERT 300 = 3000
COMMIT`,
      },
      {
        id: 'up1',
        name: '升级① · 扫描[500,600)内插550',
        color: '#3aa76d',
        text: `BEGIN
SCAN 500 600 -> u1
INSERT 550 = 5500
SCAN 500 600 -> u1b
COMMIT`,
      },
      {
        id: 'up2a',
        name: '升级②A · 扫描[700,800)',
        color: '#4f8cff',
        text: `BEGIN
SCAN 700 800 -> a
INSERT 750 = 1
COMMIT`,
      },
      {
        id: 'up2b',
        name: '升级②B · 扫描[750,900)',
        color: '#e08a2e',
        text: `BEGIN
SCAN 750 900 -> b
INSERT 750 = 2
COMMIT`,
      },
    ],
    guide: [
      // —— 阶段 A：核心谓词保护时序（精确区间模式） ——
      { session: 'T1 · 扫描[10,20)（谓词 S）', action: 'step', title: 'T1 · 单步 BEGIN', expect: '执行 #1 起，开始戳按首次 BEGIN 分配；当前为精确区间模式' },
      { session: 'T1 · 扫描[10,20)（谓词 S）', action: 'step', title: 'T1 · 单步 SCAN 10 20 -> s1', expect: '先取得精确 S 保护 [10,20)，空表结果 0 键；SCAN 记录与保护独立留存' },
      { session: 'T2 · 插入 15（落入[10,20)）', action: 'step', title: 'T2 · 单步 BEGIN', expect: 'T2 开始' },
      { session: 'T2 · 插入 15（落入[10,20)）', action: 'step', title: 'T2 · 单步 INSERT 15 = 150', expect: 'X 保护 [15,16) 与 T1 的 [10,20) 半开交叠 → 真实冲突，T2 进入区间队列（边标 语义交叠·真正阻挡 real），PC 停在 INSERT' },
      { session: 'T3 · 插入 25（与谓词无关）', action: 'step', title: 'T3 · 单步 BEGIN', expect: 'T3 开始' },
      { session: 'T3 · 插入 25（与谓词无关）', action: 'step', title: 'T3 · 单步 INSERT 25 = 250', expect: '精确模式 [25,26) 与 [10,20) 不交叠 → 立即授予并完成私有插入；T3 等待指令数=0，可以先走' },
      { session: 'T3 · 插入 25（与谓词无关）', action: 'step', title: 'T3 · 单步 COMMIT', expect: '提交键 25=250；T3 全程未等待（右侧范围页签可查交叠比较）' },
      { session: 'T1 · 扫描[10,20)（谓词 S）', action: 'step', title: 'T1 · 单步第二次 SCAN（s2）', expect: '同事务重入 S 保护；结果仍为空——T2 的 15 被挡在队列、未提交，T1 第二次扫描依旧看不到 15' },
      { session: 'T1 · 扫描[10,20)（谓词 S）', action: 'step', title: 'T1 · 单步 COMMIT', expect: 'T1 空写集提交并释放 [10,20) 保护；FIFO 泵立即授予 T2 的区间申请' },
      { session: 'T2 · 插入 15（落入[10,20)）', action: 'step', title: 'T2 · 再单步完成 INSERT 15', expect: '保护已授予（提示再点一次）；存在性通过，私有写 15=150' },
      { session: 'T2 · 插入 15（落入[10,20)）', action: 'step', title: 'T2 · 单步 COMMIT', expect: '提交键 15=150；T2 恰有 1 条等待指令（真实范围冲突所致）' },
      // —— 阶段 B：端点语义 ——
      { session: '端点r · 扫描[100,200)', action: 'step', title: '端点 r：扫描方 BEGIN + SCAN[100,200)（点两次）', expect: '空表扫描，持 [100,200) S 保护' },
      { session: '端点r · 恰在 r=200 插入', action: 'step', title: '端点 r：插入方 BEGIN + INSERT 200=2000（点两次）', expect: '[200,201) 与 [100,200) 在端点 200 相接，半开区间不交叠 → 立即授予、不等待；随后 COMMIT' },
      { session: '端点r · 扫描[100,200)', action: 'step', title: '端点 r：扫描方第二次 SCAN', expect: '结果仍为空：键 200 恰在右端点 r，不属于 [100,200)' },
      { session: '端点r · 扫描[100,200)', action: 'step', title: '端点 r：扫描方 COMMIT', expect: '释放 [100,200)；键 200=2000 留在表中但从未进入该扫描结果' },
      { session: '端点l · 扫描[300,400)', action: 'step', title: '端点 l：扫描方 BEGIN + SCAN[300,400)（点两次）', expect: '持 [300,400) S 保护' },
      { session: '端点l · 恰在 l=300 插入', action: 'step', title: '端点 l：插入方 BEGIN + INSERT 300=3000（点两次）', expect: '[300,301) 与 [300,400) 在左端点 l=300 重合 → 真实交叠，插入方阻塞等待' },
      { session: '端点l · 扫描[300,400)', action: 'step', title: '端点 l：扫描方第二次 SCAN', expect: '仍无 300（插入方未提交且被挡）' },
      { session: '端点l · 扫描[300,400)', action: 'step', title: '端点 l：扫描方 COMMIT', expect: '释放保护，插入方被唤醒' },
      { session: '端点l · 恰在 l=300 插入', action: 'step', title: '端点 l：插入方完成 INSERT 并 COMMIT（点两次）', expect: '插入 300=3000 提交；证明 l 端点属于谓词保护' },
      // —— 阶段 C：两个范围升级 ——
      { session: '升级① · 扫描[500,600)内插550', action: 'step', title: '升级①：up1 BEGIN + SCAN[500,600)（点两次）', expect: 'up1 持 S 谓词保护' },
      { session: '升级① · 扫描[500,600)内插550', action: 'step', title: '升级①：up1 INSERT 550=5500', expect: '同事务持有重叠 S 保护 → 识别为范围升级/可重入，X [55,551) 立即获准（upgrade 事件），原 S 谓词保护保留' },
      { session: '升级① · 扫描[500,600)内插550', action: 'step', title: '升级①：up1 第二次 SCAN', expect: '结果包含本事务私写 550=5500（扫描视图叠加私有写）' },
      { session: '升级① · 扫描[500,600)内插550', action: 'step', title: '升级①：up1 COMMIT', expect: '键 550=5500 提交，全部保护释放' },
      { session: '升级②A · 扫描[700,800)', action: 'step', title: '升级②：A BEGIN + SCAN[700,800)（点两次）', expect: 'A 持 S [700,800)' },
      { session: '升级②B · 扫描[750,900)', action: 'step', title: '升级②：B BEGIN + SCAN[750,900)（点两次）', expect: 'B 持 S [750,900)；两个 S 半开交叠但 S-S 共存' },
      { session: '升级②A · 扫描[700,800)', action: 'step', title: '升级②：A INSERT 750=1', expect: 'A 的 X [750,751) 与 B 的 S [750,900) 冲突 → 升级申请排队，A 保留自己的 S' },
      { session: '升级②B · 扫描[750,900)', action: 'step', title: '升级②：B INSERT 750=2', expect: 'B 的 X 同时冲突 A 的 S 与 A 的前序升级申请 → 范围等待环；检环裁决最年轻 B 受害中止，A 升级获授予' },
      { session: '升级②A · 扫描[700,800)', action: 'step', title: '升级②：A 完成 INSERT 并 COMMIT（点两次）', expect: 'A 提交键 750=1' },
      { session: '升级②B · 扫描[750,900)', action: 'restart', title: '升级②：B 点「重新启动」', expect: '新执行编号、沿用原开始戳；旧范围队列/唤醒不推进新执行' },
      { session: '升级②B · 扫描[750,900)', action: 'step', title: '升级②：B 重启后单步到 INSERT', expect: '重扫可见 A 已提交的 750=1；INSERT 750=2 因键已存在而失败、PC 停住并给出「改 PUT/换键+重启」说明，不会悄悄变更新' },
      { session: '升级②B · 扫描[750,900)', action: 'step', title: '升级②（选做）：把 B 脚本的 INSERT 改成 PUT 后重启走完', expect: '编辑脚本→主动中止/重启→PUT 750=2 提交；失败指令的可改脚本路径闭环' },
      // —— 阶段 D：粗桶对照 ——
      {
        session: '',
        action: 'range-mode',
        rangeMode: 'bucket',
        rangeBucketWidth: 100,
        title: '桶对照：先在左侧重新「载入为新实验」本场景，再到「范围锁」页签切到固定宽度桶 W=100',
        expect: '粒度= bucket/宽100；新实验状态为空，不带入上一实验的任何范围锁',
      },
      { session: 'T1 · 扫描[10,20)（谓词 S）', action: 'step', title: '桶对照：T1 BEGIN + SCAN[10,20)（点两次）', expect: '原谓词 [10,20)，实际保护扩张为桶 [0,100)（UI 同时显示两者）' },
      { session: 'T2 · 插入 15（落入[10,20)）', action: 'step', title: '桶对照：T2 BEGIN + INSERT 15（点两次）', expect: 'T2 的桶也是 [0,100)：既是桶碰撞、语义也真重叠 → real 阻挡，等待' },
      { session: 'T3 · 插入 25（与谓词无关）', action: 'step', title: '桶对照：T3 BEGIN + INSERT 25（点两次）', expect: '关键对照：T3 语义 [25,26) 与 [10,20) 不重叠，却因同桶 [0,100) 被挡，边标记「粗桶碰撞·额外阻挡 extra」；无关事务等待指令数=1' },
      { session: 'T1 · 扫描[10,20)（谓词 S）', action: 'step', title: '桶对照：T1 第二次 SCAN 仍空，然后 COMMIT（点三次）', expect: 'T1 再扫仍无 15；提交后 T2、T3 按 FIFO 依次唤醒（T2 先于 T3）' },
      { session: 'T2 · 插入 15（落入[10,20)）', action: 'step', title: '桶对照：T2 完成 INSERT + COMMIT（点两次）', expect: 'T2 提交 15=150' },
      { session: 'T3 · 插入 25（与谓词无关）', action: 'step', title: '桶对照：T3 完成 INSERT + COMMIT（点两次）', expect: 'T3 最终也提交 25=250；它的等待完全来自粗桶额外保护（不漏冲突但多等）' },
    ],
    points: [
      'SCAN 先申请覆盖整个谓词的共享范围保护、拿到完整保护后才计算结果；空结果同样把谓词保护保留到事务结束——这是“第二次扫描仍得到原结果”的真正原因，不是快照隔离。',
      'INSERT/DELETE/写键 k 取 [k,k+1) 排他保护；扫描与点写只在半开区间交叠时逻辑冲突：恰在 l 插入冲突，恰在 r 插入不冲突。',
      '私有写集的 insert/put/delete 墓碑先覆盖已提交视图；INSERT 遇已存在键、DELETE 遇缺失键都是指令失败且 PC 不动，并给出改脚本重启的新实验说明，绝不静默转成更新/插入。',
      '精确区间模式下互不相交的 T3(25) 可先走；固定宽度桶（W=100）把 [10,20) 扩成 [0,100)，T3(25) 被额外挡住——界面区分原谓词、实际保护与 real/extra 阻挡，不把桶碰撞说成语义重叠。',
      '一次多桶申请是单个 FIFO 队列申请，全有或全无；中止释放全套范围保护并整体撤销未获锁申请，旧唤醒不泄漏；扫描结果、范围锁/队列、提交写集独立留存并参与导出重放逐键核验。',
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
  if (tpl.rangeMode) {
    s = applyAction(s, {
      t: 'set-range-mode',
      granularity: tpl.rangeMode,
      bucketWidth: tpl.rangeBucketWidth ?? 100,
    });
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
