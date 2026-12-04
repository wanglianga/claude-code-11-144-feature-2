// 范围锁的纯几何与可见性计算（无 React / 无状态迁移）。
//
// 域约定（题目硬性规定）：
// - 键域固定为整数 0..9999；
// - SCAN l r 取半开谓词 [l, r)，要求 0 <= l < r <= 10000（r 是合法端点，可取 10000）；
// - 点键 k 的排他保护是 [k, k+1)；
// - 半开区间在端点处相接（如 [10,20) 与 [20,21)）不算交叠 —— 这是“恰在 r 插入”的语义基础。
//
// 本模块同时提供两种保护粒度：
// - precise：实际保护就是原区间，交叠判定精确；
// - bucket ：把区间扩张到固定宽度对齐桶，实际保护可能大于原谓词，
//            因此会产生“额外阻挡”，但桶并集一定覆盖原区间，绝不会漏冲突。

import type {
  BlockScope,
  Execution,
  ExperimentState,
  Interval,
  RangeGranularity,
  RangeLockState,
  ScanEntry,
  ScanResult,
} from './types';

export const KEY_MIN = 0;
export const KEY_MAX = 9999;
/** 谓词右端点上界（键最大 9999，点区间右端 10000） */
export const ENDPOINT_MAX = 10000;
export const DEFAULT_BUCKET_WIDTH = 100;

/** 全新实验的范围锁子状态（默认精确区间实现） */
export function defaultRangeLockState(): RangeLockState {
  return { granularity: 'precise', bucketWidth: DEFAULT_BUCKET_WIDTH, protections: [], queue: [] };
}

/** 校验 SCAN 谓词端点：整数且 0 <= l < r <= 10000 */
export function isValidPredicate(l: unknown, r: unknown): l is number {
  return (
    typeof l === 'number' &&
    typeof r === 'number' &&
    Number.isInteger(l) &&
    Number.isInteger(r) &&
    l >= KEY_MIN &&
    l < r &&
    r <= ENDPOINT_MAX
  );
}

/** 校验新指令点键：键域 0..9999 的精确整数 */
export function isValidDomainKey(k: unknown): k is number {
  return typeof k === 'number' && Number.isInteger(k) && k >= KEY_MIN && k <= KEY_MAX;
}

/** 点键 k 的半开区间 [k, k+1) */
export function pointInterval(k: number): Interval {
  return { lo: k, hi: k + 1 };
}

/** 两个半开区间是否有非空交叠（端点相接不算） */
export function intervalsOverlap(a: Interval, b: Interval): boolean {
  return Math.max(a.lo, b.lo) < Math.min(a.hi, b.hi);
}

/** 区间集合中是否存在任一与 b 交叠的区间 */
export function anyOverlap(intervals: Interval[], b: Interval): Interval | undefined {
  for (const iv of intervals) {
    if (intervalsOverlap(iv, b)) return iv;
  }
  return undefined;
}

/** 点键所在桶下标（桶按 0 对齐，宽 width） */
export function bucketIndexOf(key: number, width: number): number {
  const w = Math.max(1, Math.floor(width));
  return Math.floor(key / w);
}

/**
 * 把语义区间扩张为固定宽度桶区间。
 * [l,r) 覆盖到的桶：first=floor(l/w)，lastExclusive=ceil(r/w)。
 * 当 r 恰为桶边界时 ceil(r/w)=r/w，不会多扩右侧桶（保持半开端点语义）。
 */
export function expandToBuckets(
  semantic: Interval,
  width: number,
): { intervals: Interval[]; buckets: number[] } {
  const w = Math.max(1, Math.floor(width));
  const first = Math.floor(semantic.lo / w);
  const lastExclusive = Math.ceil(semantic.hi / w);
  const intervals: Interval[] = [];
  const buckets: number[] = [];
  for (let b = first; b < lastExclusive; b++) {
    buckets.push(b);
    intervals.push({ lo: b * w, hi: Math.min((b + 1) * w, ENDPOINT_MAX) });
  }
  return { intervals, buckets };
}

/** 按实验选择的粒度，把原始语义区间转换为“实际保护区间” */
export function protectIntervals(
  semantic: Interval,
  granularity: RangeGranularity,
  bucketWidth: number,
): { intervals: Interval[]; buckets: number[] } {
  if (granularity === 'precise') {
    return { intervals: [{ lo: semantic.lo, hi: semantic.hi }], buckets: [] };
  }
  return expandToBuckets(semantic, bucketWidth);
}

/**
 * 判定一次冲突的阻挡性质。调用时已确认“实际保护区间存在交叠且模式冲突”。
 * - 双方原始语义区间半开交叠 → 'real'（真正的谓词/键范围冲突）；
 * - 语义不交叠、仅扩张后的粗桶交叠 → 'extra'（桶碰撞导致的额外等待，不是语义重叠）。
 */
export function classifyScope(
  semanticA: Interval[],
  semanticB: Interval[],
  actualA: Interval[],
  actualB: Interval[],
): BlockScope {
  const semOverlap = semanticA.some((a) => semanticB.some((b) => intervalsOverlap(a, b)));
  if (semOverlap) return 'real';
  const actualOverlap = actualA.some((a) => actualB.some((b) => intervalsOverlap(a, b)));
  return actualOverlap ? 'extra' : 'real';
}

/**
 * 检查实际保护区间之并是否完整覆盖原谓词 [l,r)（桶扩张正确性 / 无半份保护）。
 * 端点均为整数，按合并后区间从 l 扫描到 r 即可。
 */
export function protectionCoversPredicate(actual: Interval[], l: number, r: number): boolean {
  const sorted = [...actual].sort((a, b) => a.lo - b.lo);
  let cursor = l;
  for (const iv of sorted) {
    if (iv.hi <= cursor) continue;
    if (iv.lo > cursor) return false; // 中间有缺口
    cursor = Math.max(cursor, iv.hi);
    if (cursor >= r) return true;
  }
  return cursor >= r;
}

export interface VisibleCell {
  present: boolean;
  value: number;
  /** committed=已提交表；private-write=本事务 put/insert；private-delete=本事务删除墓碑；missing=不存在 */
  via: 'committed' | 'private-write' | 'private-delete' | 'missing';
}

/**
 * 某事务视角下键 k 的当前可见值：
 * 本事务私有写集（含 delete 墓碑、insert 占位）先覆盖已提交视图；
 * 缺失是独立状态，绝不等于 0。
 */
export function visibleCell(s: ExperimentState, exec: Execution, key: number): VisibleCell {
  const w = exec.writeSet[String(key)];
  if (w) {
    if (w.op === 'delete') return { present: false, value: 0, via: 'private-delete' };
    return { present: true, value: w.value, via: 'private-write' };
  }
  const k = String(key);
  if (Object.prototype.hasOwnProperty.call(s.values, k)) {
    return { present: true, value: s.values[k] as number, via: 'committed' };
  }
  return { present: false, value: 0, via: 'missing' };
}

/**
 * 计算 SCAN [l,r) 的结果：
 * 键来源 = 已提交表键 ∪ 本事务私有写集键（仅落在谓词内、域内）；
 * 值经私有覆盖；delete 墓碑与缺失键不出现在结果中；结果按键升序。
 */
export function computeScanView(
  s: ExperimentState,
  exec: Execution,
  l: number,
  r: number,
): { entries: ScanEntry[]; privateOverlay: ScanResult['privateOverlay'] } {
  const keySet = new Set<number>();
  for (const k of Object.keys(s.values)) {
    const n = Number(k);
    if (Number.isInteger(n) && n >= l && n < r) keySet.add(n);
  }
  for (const k of Object.keys(exec.writeSet)) {
    const n = Number(k);
    if (Number.isInteger(n) && n >= l && n < r) keySet.add(n);
  }
  const entries: ScanEntry[] = [];
  for (const key of [...keySet].sort((a, b) => a - b)) {
    const cell = visibleCell(s, exec, key);
    if (cell.present) entries.push({ key, value: cell.value });
  }
  const privateOverlay = Object.values(exec.writeSet)
    .filter((w) => w.key >= l && w.key < r)
    .sort((a, b) => a.key - b.key)
    .map((w) => ({ key: w.key, op: w.op, value: w.value }));
  return { entries, privateOverlay };
}

export interface ScanVerification {
  scanId: number;
  execId: number;
  ok: boolean;
  problems: string[];
}

/**
 * 对一条已留存的 SCAN 结果做逐键与“缺失范围资格”核验（重放/保存恢复共用）：
 * 1. 谓词本身合法；
 * 2. 每个结果键都满足 l <= key < r，且升序、无重复，keys 与 entries 完全一致；
 * 3. 实际保护区间覆盖整个原谓词（空结果也保留了完整谓词保护）；
 * 4. 私有覆盖自洽：谓词内的私有 delete 不得出现在结果；私有 put/insert 必须以记录值出现。
 * 重放时“重算出的扫描与留存扫描是否逐键一致”由 replay.compareStates 的 scanResults 深比承担。
 */
export function verifyScanRecord(scan: ScanResult): ScanVerification {
  const problems: string[] = [];
  const tag = `SCAN#${scan.id}（执行#${scan.execId} [${scan.l},${scan.r})）`;

  if (!isValidPredicate(scan.l, scan.r)) problems.push(`${tag} 谓词端点非法`);

  let prev = -Infinity;
  for (const e of scan.entries) {
    if (!Number.isInteger(e.key) || e.key < scan.l || e.key >= scan.r) {
      problems.push(`${tag} 结果键 ${e.key} 不满足谓词资格 [${scan.l},${scan.r})`);
    }
    if (e.key <= prev) problems.push(`${tag} 结果未按键升序或存在重复键 ${e.key}`);
    prev = e.key;
    if (!Number.isSafeInteger(e.value)) problems.push(`${tag} 键 ${e.key} 的值不是精确安全整数`);
  }
  const entryKeys = scan.entries.map((e) => e.key);
  if (JSON.stringify(entryKeys) !== JSON.stringify(scan.keys)) {
    problems.push(`${tag} keys 数组与 entries 键集合不一致（不是只比行数能发现的问题）`);
  }
  if (scan.empty !== (scan.entries.length === 0)) problems.push(`${tag} empty 标记与结果条数矛盾`);

  if (!protectionCoversPredicate(scan.actualIntervals, scan.l, scan.r)) {
    problems.push(`${tag} 实际保护区间 ${JSON.stringify(scan.actualIntervals)} 未完整覆盖原谓词`);
  }
  if (scan.granularity === 'bucket') {
    for (const iv of scan.actualIntervals) {
      const expected = expandToBuckets({ lo: scan.l, hi: scan.r }, scan.bucketWidth);
      const ok = expected.intervals.some((x) => x.lo === iv.lo && x.hi === iv.hi);
      if (!ok) problems.push(`${tag} 桶保护区间 [${iv.lo},${iv.hi}) 不是宽 ${scan.bucketWidth} 的合法对齐桶`);
    }
  }

  // 私有覆盖自洽（以扫描记录快照里的 privateOverlay 为准）
  for (const ov of scan.privateOverlay) {
    const hit = scan.entries.find((e) => e.key === ov.key);
    if (ov.op === 'delete') {
      if (hit) problems.push(`${tag} 私有删除键 ${ov.key} 仍出现在扫描结果中`);
    } else if (!hit) {
      problems.push(`${tag} 私有${ov.op === 'insert' ? '插入' : '写入'}键 ${ov.key} 未出现在扫描结果中`);
    } else if (hit.value !== ov.value) {
      problems.push(`${tag} 键 ${ov.key} 结果值 ${hit.value} 与私有覆盖值 ${ov.value} 不一致`);
    }
  }

  return { scanId: scan.id, execId: scan.execId, ok: problems.length === 0, problems };
}

/** 核验全部扫描记录 */
export function verifyAllScans(s: ExperimentState): ScanVerification[] {
  return s.scanResults.map((scan) => verifyScanRecord(scan));
}
