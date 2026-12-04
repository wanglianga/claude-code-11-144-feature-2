// 事务并发实验台 —— 核心领域类型
// 全部状态均为可 JSON 序列化的纯数据，便于 IndexedDB 持久化与导出重放。

/** 裁决机制：等待图检环 + 确定性受害者 / 按开始戳 wait-die */
export type PolicyKind = 'deadlock' | 'wait-die';

export type LockMode = 'S' | 'X';

/**
 * 区间（半开 [lo, hi)）。键域固定为整数 0..9999，
 * 因此点键 k 的保护区间是 [k, k+1)，SCAN l r 的谓词区间是 [l, r)，
 * 端点 r 最大为 10000（合法端点而非键）。
 */
export interface Interval {
  lo: number;
  hi: number;
}

/** 范围锁实现粒度：精确区间交叠，或固定宽度粗桶（允许额外等待，不漏冲突） */
export type RangeGranularity = 'precise' | 'bucket';

/** 阻挡性质：real=原谓词/点区间语义确实交叠；extra=仅粗桶碰撞造成的额外阻挡 */
export type BlockScope = 'real' | 'extra';

/** 整数表达式：整数字面量，或 局部变量 [+|-] 常数（常数可省略，视为 +0） */
export type Expr =
  | { kind: 'lit'; value: number }
  | { kind: 'add'; varName: string; delta: number };

export type InstrKind = 'BEGIN' | 'GET' | 'PUT' | 'SCAN' | 'INSERT' | 'DELETE' | 'COMMIT' | 'ABORT';

export interface Instr {
  /** 在有效指令序列中的序号（0 起，即执行 PC 目标） */
  index: number;
  /** 源文件行号（1 起） */
  line: number;
  kind: InstrKind;
  key?: number;
  /** GET 的目标局部变量 / PUT/INSERT 加法引用的变量 / SCAN 的可选结果变量 */
  varName?: string;
  expr?: Expr;
  /** SCAN 谓词端点：取得 [l, r) 内按键升序的键值集合，要求 0 <= l < r <= 10000 */
  l?: number;
  r?: number;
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

/** 读取结果：精确安全整数，独立的“缺失”值（缺失不等于 0），或一次 SCAN 的结果集引用 */
export type CellValue =
  | { kind: 'int'; value: number }
  | { kind: 'missing' }
  | { kind: 'scan'; scanId: number };

/** 标量单元（GET 产出 / 可参与表达式）：整数或缺失；SCAN 结果是集合，不属于标量 */
export type ScalarCellValue = { kind: 'int'; value: number } | { kind: 'missing' };

/** 一次读值的来源，用于“查看每次读来自哪次提交 / 自己的写 / 哪次扫描” */
export type ReadSource =
  | { kind: 'initial'; key: number }
  | { kind: 'missing'; key: number }
  | { kind: 'committed'; key: number; commitSeq: number; execId: number }
  | { kind: 'self'; key: number; execId: number }
  | { kind: 'scan'; scanId: number };

export interface LocalVar {
  name: string;
  value: CellValue;
  source?: ReadSource;
  /** 写入该变量时的轨迹事件序号 */
  atEvent?: number;
}

/** 私有写集条目操作类型：PUT 修改既有/写入（语义为 upsert）、INSERT 仅在键不存在时成功、DELETE 墓碑 */
export type WriteOp = 'put' | 'insert' | 'delete';

export interface WriteEntry {
  key: number;
  /** put/insert 的私有值；delete 墓碑固定记 0（不代表键的值是 0，op 才是语义） */
  value: number;
  /** put/insert 的表达式；delete 无表达式 */
  expr?: Expr;
  op: WriteOp;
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
  /** 私有写集：key(String) -> WriteEntry，提交前绝不进入已提交表；delete 为墓碑 */
  writeSet: Record<string, WriteEntry>;
  /** 本执行完成的 SCAN 结果编号（指向 ExperimentState.scanResults），点击扫描可追溯 */
  scanIds: number[];
  /** 当前等待请求 id（无等待为 null；可能是记录锁申请或区间锁申请） */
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
  /** 区间类依赖：判定冲突时使用的实际保护区间（桶模式下可能是粗桶） */
  geometry?: Interval;
  /** real=原谓词/点区间语义交叠；extra=仅粗桶碰撞（不是语义重叠） */
  scope?: BlockScope;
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

// ---------------------------------------------------------------------------
// 范围（谓词）锁：SCAN 的共享谓词保护 + INSERT/DELETE/PUT 点键的排他区间保护
// ---------------------------------------------------------------------------

/** 一次区间申请所服务的指令目标（用于把保护/队列/扫描结果追溯回原指令与原谓词） */
export interface RangeTarget {
  kind: 'scan' | 'insert' | 'delete' | 'put';
  /** 原始语义区间：SCAN=[l,r)；点指令=[k,k+1)。real/extra 分类以它为准 */
  semantic: Interval;
  /** SCAN 的原谓词（与 semantic 相同，单独命名便于 UI） */
  predicate?: Interval;
  key?: number;
  varName?: string;
  scanId?: number;
  /** 对应指令下标（= 阻塞时的 PC） */
  instrIndex: number;
}

/** 已授予并持有的范围保护；一个 SCAN 多桶时 intervals 含多个桶区间，但只对应一条扫描 */
export interface RangeProtection {
  id: number;
  execId: number;
  sessionId: string;
  mode: LockMode;
  /** 实际持有的保护区间（精确模式 1 个；桶模式为覆盖谓词/点的若干桶） */
  intervals: Interval[];
  /** 申请方原始语义区间（未被桶扩张） */
  semanticIntervals: Interval[];
  granularity: RangeGranularity;
  bucketWidth: number;
  target: RangeTarget;
  grantedEventSeq?: number;
}

/** 区间锁等待申请（一次 SCAN 的多个桶合并为同一个申请，全有或全无） */
export interface RangeWaitRequest {
  id: number;
  execId: number;
  sessionId: string;
  /** 代表键（区间起点或重叠起点），兼容旧的等待展示/年龄比较 */
  key: number;
  mode: LockMode;
  /** 是否为同事务 S 谓词保护上的 X 升级/重入写 */
  isUpgrade: boolean;
  /** 实际申请的保护区间（桶扩张后） */
  intervals: Interval[];
  /** 原始语义区间 */
  semanticIntervals: Interval[];
  granularity: RangeGranularity;
  bucketWidth: number;
  target: RangeTarget;
  /** 被阻塞时的 PC（= 未完成指令下标） */
  atPc: number;
  /** 申请序号，与记录锁共用 s.seq.wait，保证跨子系统全局 FIFO 次序 */
  enqueueSeq: number;
  status: 'waiting' | 'granted' | 'cancelled';
  edges: WaitEdge[];
  ageCheck?: AgeCheck;
}

/** 范围锁子状态：粒度设置 + 持有保护 + 全局 FIFO 区间等待队列 */
export interface RangeLockState {
  granularity: RangeGranularity;
  /** 桶宽（granularity='bucket' 时生效），固定宽度桶，域 0..10000 */
  bucketWidth: number;
  protections: RangeProtection[];
  queue: RangeWaitRequest[];
}

/** SCAN 结果集中的一个键值（扫描当时的可见视图快照） */
export interface ScanEntry {
  key: number;
  value: number;
}

/**
 * 一次 SCAN 的独立留存：原谓词、实际保护、升序结果键值、
 * 以及扫描时本事务私写对该谓词的覆盖。重放/导出按此逐键核验，而不是只比行数。
 */
export interface ScanResult {
  id: number;
  eventSeq: number;
  execId: number;
  sessionId: string;
  instrIndex: number;
  line: number;
  /** 原谓词端点 */
  l: number;
  r: number;
  varName?: string;
  granularity: RangeGranularity;
  bucketWidth: number;
  /** 实际保护区间（必须覆盖 [l,r)） */
  actualIntervals: Interval[];
  /** 命中的粗桶下标（桶模式） */
  bucketIndexes: number[];
  /** [l,r) 内可见键值，按键升序 */
  entries: ScanEntry[];
  /** entries 的键（升序） */
  keys: number[];
  /** 扫描瞬间本事务私有写集中落在 [l,r) 的条目（存在与删除先覆盖已提交视图） */
  privateOverlay: { key: number; op: WriteOp; value: number }[];
  /** 结果是否为空（空结果同样保留谓词保护到事务结束） */
  empty: boolean;
}

export interface CommitWrite {
  key: number;
  /** 提交前该键的已提交值；键不存在为 null */
  from: number | null;
  /** 提交后的值；DELETE 提交删除时为 null */
  to: number | null;
  /** 写操作类型（旧数据缺省视为 put） */
  op?: WriteOp;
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
  /** 提交后的值；删除提交时为墓碑占位 0，以 deleted=true 为准 */
  value: number;
  previous: number | null;
  eventSeq: number;
  /** 该次提交删除了此键（to=null） */
  deleted?: boolean;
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
  | 'scan-result'
  | 'insert-private'
  | 'delete-private'
  | 'instr-rejected'
  | 'range-mode-changed'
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
  | { t: 'set-range-mode'; granularity: RangeGranularity; bucketWidth?: number }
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
  /** SCAN 结果编号 */
  scan: number;
  /** 范围保护编号 */
  range: number;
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
  /** 基础记录锁表：key(字符串) -> KeyLock（GET/PUT 的点锁，仍是统一兼容判断的一方） */
  locks: Record<string, KeyLock>;
  /** 范围（谓词）锁状态：粒度设置、区间保护、区间 FIFO 队列 */
  rangeLocks: RangeLockState;
  /** 全部 SCAN 谓词结果（独立留存，重放逐键核验） */
  scanResults: ScanResult[];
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

export interface ScanCheck {
  scanId: number;
  execId: number;
  ok: boolean;
  /** 逐键/谓词资格/保护覆盖核验发现的问题（空数组表示通过） */
  problems: string[];
}

export interface ReplayReport {
  consistent: boolean;
  diffs: string[];
  /** 每次 SCAN 的逐键与缺失范围资格核验结果（不只比行数） */
  scanChecks: ScanCheck[];
  replayed: {
    commitCount: number;
    executionCount: number;
    eventCount: number;
    waitingCount: number;
    rangeWaitingCount: number;
    scanCount: number;
    committedExecs: number[];
    abortedExecs: number[];
    finalValues: Record<string, number>;
  };
}
