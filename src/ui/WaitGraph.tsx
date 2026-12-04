// SVG 等待关系图：
// - 实时 Wait-For 边来自引擎依赖分析（持锁冲突 = 实线蓝；FIFO 队列前序 = 虚线紫）
// - 最近一次检环的“裁决前快照”用红色动画虚线叠加，并把已中止受害者画成幽灵节点
// - 节点是会话当前执行（含状态/开始戳），不硬编码任何事务编号

import { useMemo } from 'react';
import { buildWaitEdges } from '../engine/graph';
import { keyLabel } from '../engine/script';
import type { ExecStatus, ExperimentState, WaitEdge } from '../engine/types';

const W = 860;
const H = 420;
const NODE_W = 176;
const NODE_H = 68;
const ROW_Y = 170;
const GHOST_Y = 320;

interface GraphNode {
  key: string;
  execId: number;
  sessionId: string;
  sessionName: string;
  stamp: number;
  status: ExecStatus | 'idle';
  color: string;
  x: number;
  y: number;
  ghost?: boolean;
  victim?: boolean;
}

interface OverlayCycle {
  cycles: number[][];
  edges: WaitEdge[];
  victimExecId: number;
}

const STATUS_TEXT: Record<ExecStatus | 'idle', string> = {
  idle: '未启动',
  ready: '就绪·待单步',
  running: '运行中',
  waiting: '等待锁中',
  committed: '已提交',
  aborted: '已中止',
};

const STATUS_COLOR: Record<ExecStatus | 'idle', string> = {
  idle: '#8a97b8',
  ready: '#8a97b8',
  running: '#46d18a',
  waiting: '#ffb454',
  committed: '#46d18a',
  aborted: '#ff5d6c',
};

function slotX(index: number, count: number): number {
  if (count <= 1) return W / 2;
  return 78 + (index + 0.5) * ((W - 156) / count);
}

function edgeGeometry(a: GraphNode, b: GraphNode, bendAbove: boolean) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  // 端点裁到节点边框
  const sx = a.x + ux * (NODE_W / 2 - 4);
  const sy = a.y + uy * (NODE_H / 2 - 2);
  const ex = b.x - ux * (NODE_W / 2 - 4);
  const ey = b.y - uy * (NODE_H / 2 - 2);
  // 二次贝塞尔控制点：同行节点按方向上下弯曲，异行取中点
  let cx: number;
  let cy: number;
  if (Math.abs(dy) < 8) {
    cx = (sx + ex) / 2;
    cy = (sy + ey) / 2 + (bendAbove ? -86 : 86);
  } else {
    cx = (sx + ex) / 2 + (bendAbove ? -30 : 30);
    cy = (sy + ey) / 2;
  }
  const mx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
  const my = 0.25 * sy + 0.5 * cy + 0.25 * ey;
  return { d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`, mx, my };
}

function EdgePath({ edge, nodes, overlay }: { edge: WaitEdge; nodes: Map<string, GraphNode>; overlay?: boolean }) {
  const a = nodes.get(`e${edge.fromExecId}`);
  const b = nodes.get(`e${edge.toExecId}`);
  if (!a || !b) return null;
  const leftFirst = a.x <= b.x;
  // 同向/反向边分两侧弯曲，避免 reciprocal 边完全重叠
  const bendAbove = overlay ? true : leftFirst;
  const g = edgeGeometry(a, b, bendAbove);
  const isExtra = !overlay && edge.scope === 'extra';
  const color = overlay
    ? '#ff5d6c'
    : isExtra
      ? '#ff9f43'
      : edge.reason === 'holder-conflict'
        ? '#6aa2ff'
        : '#b57bff';
  const marker = overlay ? 'url(#arrow-red)' : isExtra ? 'url(#arrow-amber)' : edge.reason === 'holder-conflict' ? 'url(#arrow-blue)' : 'url(#arrow-purple)';
  const rangeLabel = edge.geometry
    ? `[${edge.geometry.lo},${edge.geometry.hi})·${edge.scope === 'extra' ? '桶碰撞额外' : edge.scope === 'real' ? '范围真冲突' : edge.reason === 'holder-conflict' ? '持锁冲突' : '队列在前'}`
    : `${keyLabel(edge.key, {})}·${edge.reason === 'holder-conflict' ? '持锁冲突' : '队列在前'}`;
  const label = rangeLabel;
  const labelW = label.length * (edge.geometry ? 10.5 : 11) + 14;
  return (
    <g>
      <path
        d={g.d}
        fill="none"
        stroke={color}
        strokeWidth={overlay ? 2.6 : 2}
        strokeDasharray={overlay ? '9 6' : edge.reason === 'queue-order' ? '7 5' : undefined}
        markerEnd={marker}
        className={overlay ? 'cycle-edge-path' : undefined}
        opacity={overlay ? 0.95 : 0.9}
      />
      <g transform={`translate(${g.mx.toFixed(1)},${g.my.toFixed(1)})`}>
        <rect x={-labelW / 2} y={-11} width={labelW} height={20} rx={10} fill="#0d1426" stroke={color} strokeWidth={1} opacity={0.95} />
        <text x={0} y={3.5} textAnchor="middle" fontSize={11} fill={color} fontWeight={600}>
          {label}
        </text>
      </g>
    </g>
  );
}

function NodeView({ node }: { node: GraphNode }) {
  const stroke = node.victim ? '#ff5d6c' : node.color;
  return (
    <g className={node.victim ? 'victim-node' : undefined}>
      <rect
        x={node.x - NODE_W / 2}
        y={node.y - NODE_H / 2}
        width={NODE_W}
        height={NODE_H}
        rx={12}
        fill={node.ghost ? 'rgba(255,93,108,0.08)' : '#151f38'}
        stroke={stroke}
        strokeWidth={node.victim ? 3 : 2}
        strokeDasharray={node.ghost ? '6 4' : undefined}
      />
      <circle cx={node.x - NODE_W / 2 + 14} cy={node.y - NODE_H / 2 + 16} r={5} fill={STATUS_COLOR[node.status]} />
      <text x={node.x - NODE_W / 2 + 26} y={node.y - NODE_H / 2 + 21} fontSize={13} fontWeight={700} fill="#eaf0ff">
        {node.execId >= 0 ? `执行 #${node.execId}` : '未启动'}
        <tspan fontSize={11} fontWeight={500} fill="#9fb0d0">
          {'  '}t={node.stamp || '—'}
        </tspan>
      </text>
      <text x={node.x - NODE_W / 2 + 12} y={node.y + 8} fontSize={12} fill="#c6d2ee">
        {node.sessionName.length > 13 ? `${node.sessionName.slice(0, 12)}…` : node.sessionName}
      </text>
      <text x={node.x - NODE_W / 2 + 12} y={node.y + 26} fontSize={11} fill={STATUS_COLOR[node.status]} fontWeight={600}>
        {node.ghost ? `历史快照 · ${STATUS_TEXT[node.status]}` : STATUS_TEXT[node.status]}
        {node.victim ? ' · 受害者' : ''}
      </text>
    </g>
  );
}

export function WaitGraph({ state }: { state: ExperimentState }) {
  const liveEdges = useMemo(() => buildWaitEdges(state), [state]);

  const overlay = useMemo<OverlayCycle | undefined>(() => {
    const ev = [...state.trajectory].reverse().find((e) => e.kind === 'cycle-detected');
    const data = ev?.data as OverlayCycle | undefined;
    if (data && Array.isArray(data.cycles) && data.edges) return data;
    return undefined;
  }, [state.trajectory]);

  const nodes = useMemo(() => {
    const map = new Map<string, GraphNode>();
    const slotOf = new Map<string, number>();
    state.sessions.forEach((s, i) => slotOf.set(s.id, i));
    const count = state.sessions.length;
    state.sessions.forEach((s, i) => {
      const e = s.currentExecId != null ? state.executions[s.currentExecId] : undefined;
      const node: GraphNode = {
        key: `e${e?.execId ?? -i - 1}`,
        execId: e?.execId ?? -1,
        sessionId: s.id,
        sessionName: s.name,
        stamp: e?.startStamp ?? 0,
        status: e?.status ?? 'idle',
        color: s.color,
        x: slotX(i, count),
        y: ROW_Y,
      };
      map.set(node.key, node);
    });
    // 最近环快照中、当前会话节点之外的历史执行（如重启前的受害执行）→ 幽灵节点
    overlay?.edges.forEach((ed) => {
      for (const id of [ed.fromExecId, ed.toExecId]) {
        if (map.has(`e${id}`)) continue;
        const ex = state.executions[id];
        const sid = ex?.sessionId;
        const si = sid ? slotOf.get(sid) : undefined;
        const node: GraphNode = {
          key: `e${id}`,
          execId: id,
          sessionId: sid ?? '',
          sessionName: sid ? state.sessions.find((x) => x.id === sid)?.name ?? sid : `执行 #${id}`,
          stamp: ex?.startStamp ?? 0,
          status: ex?.status ?? 'aborted',
          color: '#ff5d6c',
          x: si != null ? slotX(si, count) : W / 2,
          y: GHOST_Y,
          ghost: true,
          victim: id === overlay.victimExecId,
        };
        map.set(`e${id}`, node);
      }
    });
    return map;
  }, [state.sessions, state.executions, overlay]);

  if (state.sessions.length === 0) {
    return (
      <div className="graph-empty">
        还没有会话。请在左侧创建会话，或从「实验」页签载入教学场景模板。
      </div>
    );
  }

  return (
    <div className="wait-graph-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="wait-graph-svg" role="img" aria-label="事务等待关系图">
        <defs>
          <marker id="arrow-blue" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#6aa2ff" />
          </marker>
          <marker id="arrow-purple" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#b57bff" />
          </marker>
          <marker id="arrow-red" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#ff5d6c" />
          </marker>
          <marker id="arrow-amber" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#ff9f43" />
          </marker>
        </defs>

        {/* 最近检环快照（裁决前） */}
        {overlay?.edges.map((e, i) => (
          <EdgePath key={`ov-${i}-${e.fromExecId}-${e.toExecId}-${e.key}-${e.reason}`} edge={e} nodes={nodes} overlay />
        ))}

        {/* 当前实时等待边 */}
        {liveEdges.map((e, i) => (
          <EdgePath key={`live-${i}-${e.fromExecId}-${e.toExecId}-${e.key}-${e.reason}`} edge={e} nodes={nodes} />
        ))}

        {[...nodes.values()].map((n) => (
          <NodeView key={n.key} node={n} />
        ))}
      </svg>

      <div className="graph-legend">
        <span><i className="lg-line" style={{ background: '#6aa2ff' }} />持锁冲突边（请求 vs 当前持有者）</span>
        <span><i className="lg-line lg-dash" style={{ borderColor: '#b57bff' }} />FIFO 队列前序依赖边（不得插队）</span>
        <span><i className="lg-line" style={{ background: '#ff9f43' }} />粗桶碰撞的额外阻挡（原谓词不重叠）</span>
        <span><i className="lg-line lg-dash" style={{ borderColor: '#ff5d6c' }} />最近检环快照（裁决前，红色动画）</span>
        <span><i className="lg-dot" style={{ background: '#ffb454' }} />等待中</span>
        <span><i className="lg-dot" style={{ background: '#ff5d6c' }} />受害者/已中止</span>
      </div>
      {overlay && (
        <div className="graph-overlay-note">
          最近一次检环：环 {overlay.cycles.map((c) => `${c.join('→')}→${c[0]}`).join('；')}；
          稳定裁决受害者为执行 <b>#{overlay.victimExecId}</b>（规则见「裁决」页签）。红色虚线为裁决前的真实依赖快照。
        </div>
      )}
      {liveEdges.length === 0 && !overlay && (
        <div className="graph-overlay-note muted">当前没有等待依赖：所有活动事务的锁申请均可立即授予。</div>
      )}
      {liveEdges.length === 0 && overlay && (
        <div className="graph-overlay-note muted">当前实时队列已清空（环已裁决、锁已释放并唤醒）；上图保留最近环快照供对照。</div>
      )}
    </div>
  );
}

/** 锁与队列状态板：每个键的持有者（S/X）与 FIFO 队列 */
export function LockBoard({ state }: { state: ExperimentState }) {
  const keys = Array.from(
    new Set([...Object.keys(state.initialTable), ...Object.keys(state.locks)].map(Number)),
  ).sort((a, b) => a - b);

  if (keys.length === 0) return <div className="muted pad">暂无锁状态。</div>;

  return (
    <div className="lock-board">
      {keys.map((key) => {
        const lock = state.locks[String(key)];
        const committed = state.values[String(key)];
        const label = keyLabel(key, state.keyLabels);
        return (
          <div className="lock-key-card" key={key}>
            <div className="lock-key-head">
              <span className="key-chip">键 {key}{state.keyLabels[String(key)] ? ` · ${label}` : ''}</span>
              <span className="committed-value">
                已提交值：<b>{committed === undefined ? '缺失' : committed}</b>
              </span>
            </div>
            <div className="lock-row">
              <span className="lock-row-label">持有者</span>
              {lock && lock.holders.length > 0 ? (
                <div className="chip-list">
                  {lock.holders.map((h) => {
                    const sess = state.sessions.find((s) => s.id === h.sessionId);
                    return (
                      <span key={`${h.execId}-${h.mode}`} className={`lock-chip mode-${h.mode}`} title={`${sess?.name ?? h.sessionId} 执行 #${h.execId}`}>
                        {h.mode} · #{h.execId} {sess?.name ? `· ${sess.name.length > 8 ? sess.name.slice(0, 8) : sess.name}` : ''}
                      </span>
                    );
                  })}
                </div>
              ) : (
                <span className="muted">无（锁空闲）</span>
              )}
            </div>
            <div className="lock-row">
              <span className="lock-row-label">等待队列</span>
              {lock && lock.queue.length > 0 ? (
                <div className="chip-list queue-chips">
                  {lock.queue.map((q, i) => (
                    <span key={q.id} className="queue-chip" title={q.edges.map((e) => e.detail).join('\n')}>
                      {i + 1}. #{q.id} 执行#{q.execId} {q.mode}
                      {q.isUpgrade ? '升级' : ''} · PC{q.atPc + 1}
                      {q.ageCheck ? ` · t${q.ageCheck.requesterStamp}${q.ageCheck.allowedToWait ? '可等' : '应死'}` : ''}
                    </span>
                  ))}
                </div>
              ) : (
                <span className="muted">空（FIFO）</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
