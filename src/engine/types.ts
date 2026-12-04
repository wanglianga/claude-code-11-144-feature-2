// 事务并发实验台 —— 核心领域类型
// 全部状态均为可 JSON 序列化的纯数据，便于 IndexedDB 持久化与导出重放。

/** 裁决机制：等待图检环 + 确定性受害者 / 按开始戳 wait-die */
export type PolicyKind = 'deadlock' | 'wait-die';

export type LockMode = 'S' | 'X';

/** 整数表达式：整数字面量，或 局部变量 [+|-] 常数（常数可省略，视为 +0） */
export type Expr =
  | { kind: 'lit'; value: number }
  | { kind: 'add'; varName: string; delta: number };

export type InstrKind = 'BEGIN' | 'GET' | 'PUT' | 'COMMIT' | 'ABORT';

export interface Instr {
  /** 在有效指令序列中的序号（0 起，即执行 PC 目标） */
  index: number;
  /** 源文件行号（1 起） */
  line: number;
  kind: InstrKind;
  key?: number;
  /** GET 的目标局部变量 / PUT 加法引用的变量 */
  varName?: string;
  expr?: Expr;
  raw: string;
}

export interface ScriptError {
  line: number;
  message: string;
}

export interface ScriptParse {
  text: string;
  instructions: Instr[];
  errors: ScriptError[];
}

/** 读取结果：精确安全整数，或独立的“缺失”值（缺失不等于 0） */
export type CellValue = { kind: 'int'; value: number } | { kind: 'missing' };

/** 一次读值的来源，用于“查看每次读来自哪次提交 / 自己的写” */
export type ReadSource =
  | { kind: 'initial'; key: number }
  | { kind: 'missing'; key: number }
  | { kind: 'committed'; key: number; commitSeq: number; execId: number }
  | { kind: 'self'; key: number; execId: number };

export interface LocalVar {
  name: string;
  value: CellValue;
  source?: ReadSource;
  /** 写入该变量时的轨迹事件序号 */
  atEvent?: number;
}

export interface WriteEntry {
  key: number;
  value: number;
  expr: Expr;
  atEvent: number;
}

export type ExecStatus = 'ready' | 'running' | 'waiting' | 'committed' | 'aborted';

export interface Execution {
  /** 唯一执行编号（全局单调，每次运行/重启都新分配） */
  execId: number;
  sessionId: string;
  /** 逻辑事务标识（等于会话 id；重启不变） */
  logicalId: string;
  /** 逻辑事务的原始开始戳：首次 BEGIN 时分配，重启新执行沿用 */
  startStamp: number;
  /** 上一次执行编号（重启链） */
  restartOf: number | null;
  /** 本次执行所用脚本快照（中途改脚本不影响它） */
  script: Instr[];
  scriptVersion: number;
  status: ExecStatus;
  /** 程序计数器：下一条待执行指令下标；阻塞时停在被阻塞指令上，不越过 */
  pc: number;
  /** 最近一次发生阻塞的指令下标（被唤醒后、该指令真正执行完前保持） */
  blockedPc?: number;
  /** 局部变量（名字 -> 值与来源） */
  locals: Record<string, LocalVar>;
  /** 私有写集：key(String) -> WriteEntry，提交前绝不进入已提交表 */
  writeSet: Record<string, WriteEntry>;
  /** 当前等待请求 id（无等待为 null） */
  waitRequestId: number | null;
  begun: boolean;
  createdAtEvent: number;
  finishedEvent?: number;
  commitSeq?: number;
  abortReason?: string;
  /** 执行过的指令条数（用于展示中止前已完成工作） */
  stepsExecuted: number;
  /** 最近一次指令级错误（如缺失值参与加法、整数越界） */
  instructionError?: { instrIndex: number; message: string };
  /** 关联轨迹事件序号 */
  eventSeqs: number[];
}

export interface Session {
  id: string;
  name: string;
  /** 编辑器中的脚本文本（可能含尚未保存的语法错误） */
  scriptText: string;
  /** 最近一次解析成功的脚本（运行/重启实际使用） */
  script: Instr[];
  scriptVersion: number;
  logicalId: string;
  /** 逻辑事务原始开始戳；首次 BEGIN 后确定，重启沿用 */
  startStamp: number | null;
  /** 当前（含已结束的）执行 id；重启时指向新执行 */
  currentExecId: number | null;
  createdAt: number;
  color: string;
}

export interface HeldLock {
  execId: number;
  sessionId: string;
  mode: LockMode;
}

export type WaitDepReason = 'holder-conflict' | 'queue-order';

export interface WaitEdge {
  fromExecId: number;
  fromSessionId: string;
  toExecId: number;
  toSessionId: string;
  key: number;
  reason: WaitDepReason;
  detail: string;
}

export interface AgeCheck {
  requesterStamp: number;
  blockerStamp: number;
  blockerExecId: number;
  /** true=老事务可等新事务；false=新事务遇到更老阻挡者，必须中止 */
  allowedToWait: boolean;
  note: string;
}

export interface WaitRequest {
  id: number;
  execId: number;
  sessionId: string;
  key: number;
  mode: LockMode;
  /** 是否为 S -> X 升级申请（升级期间保留原 S 锁） */
  isUpgrade: boolean;
  /** 被阻塞时的 PC（= 未完成的指令下标） */
  atPc: number;
  /** 申请序号，决定 FIFO 次序 */
  enqueueSeq: number;
  status: 'waiting' | 'granted' | 'cancelled';
  /** 最近一次依赖分析得到的边（含持锁冲突与队首前序请求） */
  edges: WaitEdge[];
  ageCheck?: AgeCheck;
}

export interface KeyLock {
  key: number;
  /** 当前持锁者（升级时同一 exec 的条目 mode 由 S 变 X） */
  holders: HeldLock[];
  /** 等待队列，严格按申请序；已授予/取消的请求会移出 */
  queue: WaitRequest[];
}

export interface CommitWrite {
  key: number;
  /** 提交前该键的已提交值；键不存在为 null */
  from: number | null;
  to: number;
}

export interface CommitRecord {
  commitSeq: number;
  execId: number;
  sessionId: string;
  startStamp: number;
  eventSeq: number;
  writes: CommitWrite[];
}

export interface ProvenanceEntry {
  commitSeq: number;
  execId: number;
  sessionId: string;
  value: number;
  previous: number | null;
  eventSeq: number;
}

export type TraceKind =
  | 'experiment-created'
  | 'session-created'
  | 'script-edited'
  | 'restart'
  | 'begin'
  | 'get-committed'
  | 'get-missing'
  | 'get-self'
  | 'lock-granted'
  | 'lock-upgrade-granted'
  | 'wait-enqueue'
  | 'wait-granted'
  | 'wait-cancelled'
  | 'put-private'
  | 'expr-rejected'
  | 'commit'
  | 'abort'
  | 'cycle-detected'
  | 'waitdie-decision'
  | 'victim-abort'
  | 'stale-event'
  | 'info';

export interface TraceEvent {
  seq: number;
  kind: TraceKind;
  message: string;
  sessionId?: string;
  execId?: number;
  key?: number;
  data?: unknown;
}

/** 用户操作日志：导出与重放的唯一输入序列 */
export type UserAction =
  | { t: 'create-session'; id: string; name: string; text: string; color?: string }
  | { t: 'rename-session'; sessionId: string; name: string }
  | { t: 'edit-script'; sessionId: string; text: string }
  | { t: 'set-policy'; policy: PolicyKind }
  | { t: 'step'; sessionId: string }
  | { t: 'abort'; sessionId: string }
  | { t: 'restart'; sessionId: string };

export interface SeqCounters {
  exec: number;
  stamp: number;
  commit: number;
  wait: number;
  event: number;
  session: number;
}

export interface AdjudicationOutcome {
  mechanism: PolicyKind;
  /** 检测到的环（每个环为执行编号序列，首尾不重复） */
  cycles: number[][];
  edges: WaitEdge[];
  /** 本轮被裁决中止的执行编号 */
  victimExecIds: number[];
  rule: string;
  messages: string[];
}

export type StepOutcome =
  | { ok: true; kind: 'executed'; sessionId: string; execId: number; message: string }
  | { ok: true; kind: 'blocked'; sessionId: string; execId: number; waitId: number; message: string }
  | { ok: true; kind: 'committed'; sessionId: string; execId: number; commitSeq: number; message: string }
  | { ok: true; kind: 'aborted'; sessionId: string; execId: number; message: string; reason: string }
  | { ok: false; kind: 'error'; sessionId: string; execId?: number; message: string }
  | { ok: false; kind: 'noop'; sessionId: string; execId?: number; message: string };

/** 一个实验的完整运行态（四切片均从此对象拆分持久化） */
export interface ExperimentState {
  id: string;
  name: string;
  templateId?: string;
  policy: PolicyKind;
  /** 初表：整数键(字符串化) -> 整数 */
  initialTable: Record<string, number>;
  /** 键的展示别名，如 {"1":"A","2":"B"} */
  keyLabels: Record<string, string>;
  /** 已提交表当前值 */
  values: Record<string, number>;
  /** 每个键的提交溯源历史 */
  provenance: Record<string, ProvenanceEntry[]>;
  commits: CommitRecord[];
  commitSeq: number;
  sessions: Session[];
  /** 所有执行（含已提交/已中止的历史执行），按 execId 索引 */
  executions: Record<number, Execution>;
  /** 锁表：key(字符串) -> KeyLock */
  locks: Record<string, KeyLock>;
  /** 全局运行轨迹 */
  trajectory: TraceEvent[];
  /** 用户操作日志（重放依据） */
  actionLog: UserAction[];
  seq: SeqCounters;
  lastOutcome?: StepOutcome;
  lastAdjudication?: AdjudicationOutcome;
  /** 最近一次持久化时间（由控制器填写，不参与重放比较） */
  lastSavedAt?: number;
}

/** 导出包：输入（初表/配置/脚本/操作）+ 逐步操作 + 状态快照 */
export interface ExperimentExport {
  format: 'txn-lab-export';
  version: 1;
  exportedAt: string;
  experiment: {
    id: string;
    name: string;
    templateId?: string;
    policy: PolicyKind;
    initialTable: Record<string, number>;
    keyLabels: Record<string, string>;
  };
  actions: UserAction[];
  stateSnapshot: ExperimentState;
}

export interface ReplayReport {
  consistent: boolean;
  diffs: string[];
  replayed: {
    commitCount: number;
    executionCount: number;
    eventCount: number;
    waitingCount: number;
    committedExecs: number[];
    abortedExecs: number[];
    finalValues: Record<string, number>;
  };
}
