// 浏览器 IndexedDB 适配 + 实验四切片仓储。
// 每个实验的状态被拆成四个对象存储分别写入；读取时拼装回 ExperimentState。
// 仓储函数只依赖 KV 接口，因此同一套保存/恢复逻辑可在 Node 测试中用 MemoryKV 验证。

import type { ExperimentState } from '../engine/types';
import { defaultRangeLockState } from '../engine/range';
import { KV, STORES } from './kv';

const DB_NAME = 'txn-concurrency-lab';
const DB_VERSION = 2;

interface StoreSpec {
  name: string;
  keyPath: string;
}

const SCHEMA: StoreSpec[] = [
  { name: STORES.meta, keyPath: 'id' },
  { name: STORES.committed, keyPath: 'experimentId' },
  { name: STORES.private, keyPath: 'experimentId' },
  { name: STORES.locks, keyPath: 'experimentId' },
  { name: STORES.trajectory, keyPath: 'experimentId' },
  { name: STORES.ranges, keyPath: 'experimentId' },
];

/** 原生 IndexedDB 的 Promise 化 KV 实现 */
export class IdbKV implements KV {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('当前环境没有 IndexedDB'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const spec of SCHEMA) {
          if (!db.objectStoreNames.contains(spec.name)) {
            db.createObjectStore(spec.name, { keyPath: spec.keyPath });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
    });
    return this.dbPromise;
  }

  private tx(store: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return this.open().then((db) => db.transaction(store, mode).objectStore(store));
  }

  async get<T>(store: string, key: string): Promise<T | undefined> {
    const os = await this.tx(store, 'readonly');
    return await new Promise<T | undefined>((resolve, reject) => {
      const req = os.get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  async set(store: string, key: string, value: unknown): Promise<void> {
    const os = await this.tx(store, 'readwrite');
    await new Promise<void>((resolve, reject) => {
      const req = os.put(value);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    void key;
  }

  async delete(store: string, key: string): Promise<void> {
    const os = await this.tx(store, 'readwrite');
    await new Promise<void>((resolve, reject) => {
      const req = os.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async keys(store: string): Promise<string[]> {
    const os = await this.tx(store, 'readonly');
    return await new Promise<string[]>((resolve, reject) => {
      const req = os.getAllKeys();
      req.onsuccess = () => resolve((req.result as IDBValidKey[]).map((k) => String(k)));
      req.onerror = () => reject(req.error);
    });
  }
}

export interface ExperimentMeta {
  id: string;
  name: string;
  templateId?: string;
  policy: ExperimentState['policy'];
  sessionCount: number;
  updatedAt: number;
  commitSeq: number;
}

// ---- 切片载荷类型 ----

interface CommittedSlice {
  experimentId: string;
  initialTable: Record<string, number>;
  keyLabels: Record<string, string>;
  values: Record<string, number>;
  provenance: ExperimentState['provenance'];
  commits: ExperimentState['commits'];
  commitSeq: number;
  policy: ExperimentState['policy'];
  name: string;
  templateId?: string;
}

interface PrivateSlice {
  experimentId: string;
  sessions: ExperimentState['sessions'];
  executions: ExperimentState['executions'];
  seq: ExperimentState['seq'];
}

interface LocksSlice {
  experimentId: string;
  locks: ExperimentState['locks'];
}

interface TrajectorySlice {
  experimentId: string;
  trajectory: ExperimentState['trajectory'];
  actionLog: ExperimentState['actionLog'];
  lastOutcome: ExperimentState['lastOutcome'];
  lastAdjudication: ExperimentState['lastAdjudication'];
}

interface RangesSlice {
  experimentId: string;
  rangeLocks: ExperimentState['rangeLocks'];
  scanResults: ExperimentState['scanResults'];
}

/** 把完整状态拆成五个切片分别写入 */
export async function saveExperimentSlices(kv: KV, s: ExperimentState, now: number): Promise<void> {
  const meta: ExperimentMeta = {
    id: s.id,
    name: s.name,
    templateId: s.templateId,
    policy: s.policy,
    sessionCount: s.sessions.length,
    updatedAt: now,
    commitSeq: s.commitSeq,
  };
  const committed: CommittedSlice = {
    experimentId: s.id,
    name: s.name,
    templateId: s.templateId,
    policy: s.policy,
    initialTable: s.initialTable,
    keyLabels: s.keyLabels,
    values: s.values,
    provenance: s.provenance,
    commits: s.commits,
    commitSeq: s.commitSeq,
  };
  const priv: PrivateSlice = {
    experimentId: s.id,
    sessions: s.sessions,
    executions: s.executions,
    seq: s.seq,
  };
  const locksSlice: LocksSlice = { experimentId: s.id, locks: s.locks };
  const traj: TrajectorySlice = {
    experimentId: s.id,
    trajectory: s.trajectory,
    actionLog: s.actionLog,
    lastOutcome: s.lastOutcome,
    lastAdjudication: s.lastAdjudication,
  };
  const ranges: RangesSlice = {
    experimentId: s.id,
    rangeLocks: s.rangeLocks,
    scanResults: s.scanResults,
  };
  await Promise.all([
    kv.set(STORES.meta, s.id, meta),
    kv.set(STORES.committed, s.id, committed),
    kv.set(STORES.private, s.id, priv),
    kv.set(STORES.locks, s.id, locksSlice),
    kv.set(STORES.trajectory, s.id, traj),
    kv.set(STORES.ranges, s.id, ranges),
  ]);
}

/** 从五个切片拼装完整状态；任一核心切片缺失则返回 null（范围切片为新增，旧数据可缺省） */
export async function loadExperimentSlices(kv: KV, id: string): Promise<ExperimentState | null> {
  const [meta, committed, priv, locksSlice, traj, rangesSlice] = await Promise.all([
    kv.get<ExperimentMeta>(STORES.meta, id),
    kv.get<CommittedSlice>(STORES.committed, id),
    kv.get<PrivateSlice>(STORES.private, id),
    kv.get<LocksSlice>(STORES.locks, id),
    kv.get<TrajectorySlice>(STORES.trajectory, id),
    kv.get<RangesSlice>(STORES.ranges, id),
  ]);
  if (!meta || !committed || !priv || !locksSlice || !traj) return null;
  return {
    id: meta.id,
    name: meta.name,
    templateId: meta.templateId,
    policy: committed.policy,
    initialTable: committed.initialTable,
    keyLabels: committed.keyLabels,
    values: committed.values,
    provenance: committed.provenance,
    commits: committed.commits,
    commitSeq: committed.commitSeq,
    sessions: priv.sessions,
    executions: priv.executions,
    locks: locksSlice.locks,
    rangeLocks: rangesSlice?.rangeLocks ?? defaultRangeLockState(),
    scanResults: rangesSlice?.scanResults ?? [],
    trajectory: traj.trajectory,
    actionLog: traj.actionLog,
    seq: priv.seq,
    lastOutcome: traj.lastOutcome,
    lastAdjudication: traj.lastAdjudication,
  };
}

export async function listExperiments(kv: KV): Promise<ExperimentMeta[]> {
  const keys = await kv.keys(STORES.meta);
  const metas = await Promise.all(keys.map((k) => kv.get<ExperimentMeta>(STORES.meta, k)));
  return metas
    .filter((m): m is ExperimentMeta => !!m)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteExperimentSlices(kv: KV, id: string): Promise<void> {
  await Promise.all([
    kv.delete(STORES.meta, id),
    kv.delete(STORES.committed, id),
    kv.delete(STORES.private, id),
    kv.delete(STORES.locks, id),
    kv.delete(STORES.trajectory, id),
  ]);
}

/** 各切片条目数/字节数，供持久化面板展示“分别保存” */
export async function sliceStats(kv: KV, id: string): Promise<Record<string, { records: number; bytes: number }>> {
  const read = (payload: unknown) => ({
    records: payload ? 1 : 0,
    bytes: payload ? JSON.stringify(payload).length : 0,
  });
  const [c, p, l, t, r] = await Promise.all([
    kv.get(STORES.committed, id),
    kv.get(STORES.private, id),
    kv.get(STORES.locks, id),
    kv.get(STORES.trajectory, id),
    kv.get(STORES.ranges, id),
  ]);
  return {
    [STORES.committed]: read(c),
    [STORES.private]: read(p),
    [STORES.locks]: read(l),
    [STORES.trajectory]: read(t),
    [STORES.ranges]: read(r),
  };
}
