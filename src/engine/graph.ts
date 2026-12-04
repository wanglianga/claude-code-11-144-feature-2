// 等待关系图：依赖分析、Wait-For 边构造与环检测。
//
// 关键语义（题目硬性要求）：
// 1. 共享锁 S 之间可共存；排他锁 X 与任何其他持有者冲突。
// 2. 升级（S -> X）保留本事务自己的 S 锁，只与“其他持有者”冲突。
// 3. 等待队列按申请序 FIFO，不得插队：新申请不仅等当前持锁者，
//    还等队列中排在前面的所有未决申请（queue-order 边）。
//    因此不能只看当前持锁者来画依赖。

import type { ExperimentState, LockMode, WaitEdge, WaitRequest } from './types';

/** 申请模式 req 与已持有模式 held 是否冲突（持有者属于另一个事务时才调用） */
export function modesConflict(req: LockMode, held: LockMode): boolean {
  if (req === 'X' || held === 'X') return true;
  return false; // S 与 S 共存
}

export function sessionNameOf(state: ExperimentState, sessionId: string): string {
  return state.sessions.find((s) => s.id === sessionId)?.name ?? sessionId;
}

export function execSessionId(state: ExperimentState, execId: number): string | undefined {
  return state.executions[execId]?.sessionId;
}

function edge(
  state: ExperimentState,
  fromExecId: number,
  toExecId: number,
  key: number,
  reason: WaitEdge['reason'],
  detail: string,
): WaitEdge {
  const fromSid = state.executions[fromExecId]?.sessionId ?? '';
  const toSid = state.executions[toExecId]?.sessionId ?? '';
  return {
    fromExecId,
    fromSessionId: fromSid,
    toExecId,
    toSessionId: toSid,
    key,
    reason,
    detail: `${detail}（${sessionNameOf(state, fromSid)}#${fromExecId} → ${sessionNameOf(state, toSid)}#${toExecId}，键 ${key}）`,
  };
}

/**
 * 分析某个（已在队列中或即将入队的）申请的全部依赖。
 * @param queueIndex 该申请在队列中的位置；新申请传当前队列长度（排在队尾）。
 */
export function dependencyAnalysis(
  state: ExperimentState,
  execId: number,
  key: number,
  mode: LockMode,
  isUpgrade: boolean,
  queueIndex: number,
): WaitEdge[] {
  const edges: WaitEdge[] = [];
  const lock = state.locks[String(key)];
  if (!lock) return edges;

  // (a) 当前持锁者中与本申请冲突的“其他事务”。
  //     升级时自己的 S 也是 holders 之一，按 execId 排除自身。
  for (const h of lock.holders) {
    if (h.execId === execId) continue;
    if (modesConflict(mode, h.mode)) {
      const reqDesc = isUpgrade ? `S→X 升级申请 ${mode}` : `申请 ${mode} 锁`;
      edges.push(
        edge(
          state,
          execId,
          h.execId,
          key,
          'holder-conflict',
          `${reqDesc}与持有者 ${h.mode} 锁冲突`,
        ),
      );
    }
  }

  // (b) FIFO 队列中排在本申请之前的所有未决请求：它们不获批，本申请就不能越过。
  const predecessors = lock.queue.slice(0, queueIndex);
  predecessors.forEach((q: WaitRequest, pos) => {
    if (q.execId === execId) return;
    edges.push(
      edge(
        state,
        execId,
        q.execId,
        key,
        'queue-order',
        `申请序第 ${pos + 1} 位的前序请求（${q.mode}${q.isUpgrade ? ' 升级' : ''}）尚在队列，按 FIFO 不得插队`,
      ),
    );
  });

  // 去重（同一对事务+键+原因只保留一条）
  const seen = new Set<string>();
  return edges.filter((e) => {
    const k = `${e.fromExecId}->${e.toExecId}|${e.key}|${e.reason}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 为当前所有等待请求重建完整 Wait-For 边集 */
export function buildWaitEdges(state: ExperimentState): WaitEdge[] {
  const all: WaitEdge[] = [];
  for (const lock of Object.values(state.locks)) {
    lock.queue.forEach((q, idx) => {
      const fresh = dependencyAnalysis(state, q.execId, q.key, q.mode, q.isUpgrade, idx);
      // 回写请求上的快照边，供 UI 与裁决解释使用
      q.edges = fresh;
      all.push(...fresh);
    });
  }
  const seen = new Set<string>();
  return all.filter((e) => {
    const k = `${e.fromExecId}->${e.toExecId}|${e.key}|${e.reason}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 构造邻接表（执行编号 -> 目标执行编号集合） */
export function buildAdjacency(edges: WaitEdge[]): Map<number, Set<number>> {
  const adj = new Map<number, Set<number>>();
  for (const e of edges) {
    if (!adj.has(e.fromExecId)) adj.set(e.fromExecId, new Set());
    adj.get(e.fromExecId)!.add(e.toExecId);
  }
  return adj;
}

/**
 * 枚举有向图中的所有简单环，每个环以环上最小执行编号为起点规范化，
 * 返回形如 [a, b, c] 的序列（边 a→b→c→a）。图规模很小，直接 DFS。
 */
export function findCycles(edges: WaitEdge[]): number[][] {
  const adj = buildAdjacency(edges);
  const nodes = [...adj.keys()].sort((a, b) => a - b);
  const cycles: number[][] = [];
  const seenCycle = new Set<string>();

  for (const start of nodes) {
    const path: number[] = [start];
    const visited = new Set<number>([start]);

    const dfs = (cur: number) => {
      const nexts = adj.get(cur);
      if (!nexts) return;
      for (const nxt of [...nexts].sort((a, b) => a - b)) {
        if (nxt === start && path.length >= 2) {
          // 只保留以最小节点 start 开头的环：start 必须是环上最小编号
          const minInCycle = Math.min(...path);
          if (minInCycle === start) {
            const key = path.join('>');
            if (!seenCycle.has(key)) {
              seenCycle.add(key);
              cycles.push([...path]);
            }
          }
        } else if (!visited.has(nxt) && nxt > start) {
          // nxt > start 保证每个环只从其最小节点发起一次
          visited.add(nxt);
          path.push(nxt);
          dfs(nxt);
          path.pop();
          visited.delete(nxt);
        }
      }
    };
    dfs(start);
  }
  return cycles;
}

/** 环上全部执行编号（去重） */
export function cycleNodes(cycles: number[][]): number[] {
  const set = new Set<number>();
  cycles.forEach((c) => c.forEach((id) => set.add(id)));
  return [...set].sort((a, b) => a - b);
}

/** 给定等待边，返回某执行的全部直接依赖目标（用于年龄比较等） */
export function directBlockers(edges: WaitEdge[], execId: number): WaitEdge[] {
  return edges.filter((e) => e.fromExecId === execId);
}
