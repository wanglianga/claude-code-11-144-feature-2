// 键值存储抽象：浏览器用 IndexedDB 实现，测试用内存实现。
// 四个实验切片分别落在不同 store，满足“已提交状态 / 会话私有状态 / 锁队列 / 运行轨迹分别保存”。

export const STORES = {
  /** 实验元数据索引 */
  meta: 'experiments',
  /** 切片 1：表的已提交状态（初表 + 当前表 + 提交记录 + 溯源） */
  committed: 'slice_committed',
  /** 切片 2：会话与各执行的私有状态（脚本/PC/局部变量/私有写集） */
  private: 'slice_private',
  /** 切片 3：基础记录锁表与等待队列 */
  locks: 'slice_locks',
  /** 切片 4：运行轨迹 + 用户操作日志 + 计数器 */
  trajectory: 'slice_trajectory',
  /** 切片 5：范围谓词锁/区间队列 + SCAN 谓词结果（独立留存） */
  ranges: 'slice_ranges',
} as const;

export type StoreName = (typeof STORES)[keyof typeof STORES];

export interface KV {
  get<T = unknown>(store: string, key: string): Promise<T | undefined>;
  set(store: string, key: string, value: unknown): Promise<void>;
  delete(store: string, key: string): Promise<void>;
  keys(store: string): Promise<string[]>;
}

/** 测试 / Node 环境使用的内存 KV */
export class MemoryKV implements KV {
  private maps = new Map<string, Map<string, unknown>>();

  private table(store: string): Map<string, unknown> {
    let m = this.maps.get(store);
    if (!m) {
      m = new Map();
      this.maps.set(store, m);
    }
    return m;
  }

  async get<T>(store: string, key: string): Promise<T | undefined> {
    return this.table(store).get(key) as T | undefined;
  }

  async set(store: string, key: string, value: unknown): Promise<void> {
    this.table(store).set(key, structuredClone(value));
  }

  async delete(store: string, key: string): Promise<void> {
    this.table(store).delete(key);
  }

  async keys(store: string): Promise<string[]> {
    return [...this.table(store).keys()];
  }
}
