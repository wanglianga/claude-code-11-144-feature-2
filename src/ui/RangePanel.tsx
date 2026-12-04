// 范围锁 / 谓词页签：
// - 粒度切换（精确半开区间 / 固定宽度桶）与桶宽；
// - 0..10000 键域区间轴：原谓词（空心）vs 实际保护（实心），持有保护与等待申请分泳道；
// - 每次 SCAN 的独立结果卡片（逐键值 + 私有覆盖 + 完整性核验），点击可追到会话脚本/私写；
// - 范围保护板、区间 FIFO 队列（每条边标注 真正冲突 real / 粗桶额外阻挡 extra）；
// - 历史区间等待记录与“无关事务等待指令数”统计（全部来自引擎轨迹，不另造数据）。

import { useMemo, useState, type ReactNode } from 'react';
import type { LabController } from './controller';
import { verifyAllScans } from '../engine/range';
import type {
  ExperimentState,
  Interval,
  RangeProtection,
  ScanResult,
  TraceEvent,
  WaitEdge,
} from '../engine/types';

// ---------------------------------------------------------------------------
// 小部件
// ---------------------------------------------------------------------------

function ScopeBadge({ scope }: { scope?: 'real' | 'extra' }) {
  if (scope === 'extra') return <span className="scope-badge scope-extra">粗桶额外阻挡</span>;
  if (scope === 'real') return <span className="scope-badge scope-real">语义真正冲突</span>;
  return null;
}

function IntervalChips({ intervals, className = '' }: { intervals: Interval[]; className?: string }) {
  return (
    <span className={`interval-chips ${className}`}>
      {intervals.map((iv, i) => (
        <code className="interval-chip" key={i}>
          [{iv.lo},{iv.hi})
        </code>
      ))}
    </span>
  );
}

function sessionName(state: ExperimentState, sessionId?: string): string {
  if (!sessionId) return '?';
  return state.sessions.find((s) => s.id === sessionId)?.name ?? sessionId;
}

function targetDesc(t: RangeProtection['target']): string {
  if (t.kind === 'scan') return `SCAN [${t.predicate?.lo},${t.predicate?.hi})`;
  return `${t.kind === 'insert' ? 'INSERT' : t.kind === 'delete' ? 'DELETE' : 'PUT'} 键 ${t.key}`;
}

// ---------------------------------------------------------------------------
// 区间轴 SVG
// ---------------------------------------------------------------------------

const AX_W = 860;
const AX_L = 176;
const AX_R = 824;
const AX_DOMAIN = 10000;
const ROW_H = 24;
const GROUP_H = 20;
const AX_TOP = 10;

interface AxisRow {
  key: string;
  label: string;
  mode: 'S' | 'X' | 'WAIT' | 'SCAN';
  actual: Interval[];
  semantic: Interval[];
  scopeExtra?: boolean;
}

function xOf(k: number): number {
  return AX_L + (k / AX_DOMAIN) * (AX_R - AX_L);
}

function RangeAxis({ state }: { state: ExperimentState }) {
  const rows = useMemo<{ groups: { title: string; rows: AxisRow[] }[]; height: number }>(() => {
    const groups: { title: string; rows: AxisRow[] }[] = [];

    const protRows: AxisRow[] = state.rangeLocks.protections.map((p) => ({
      key: `p${p.id}`,
      label: `P#${p.id} E${p.execId} ${p.mode} · ${targetDesc(p.target)}${p.intervals.length > 1 ? ` ×${p.intervals.length}桶` : ''}`,
      mode: p.mode,
      actual: p.intervals,
      semantic: p.semanticIntervals,
    }));
    if (protRows.length) groups.push({ title: '当前持有中的范围保护（实际保护）', rows: protRows });

    const qRows: AxisRow[] = state.rangeLocks.queue.map((q) => ({
      key: `q${q.id}`,
      label: `Q#${q.id} E${q.execId} ${q.mode}${q.isUpgrade ? '升级' : ''} · ${targetDesc(q.target)}`,
      mode: 'WAIT',
      actual: q.intervals,
      semantic: q.semanticIntervals,
      scopeExtra: q.edges.some((e) => e.scope === 'extra') && !q.edges.some((e) => e.scope === 'real'),
    }));
    if (qRows.length) groups.push({ title: '等待中的区间申请（未获完整保护不返回结果）', rows: qRows });

    const scanRows: AxisRow[] = [...state.scanResults].reverse().map((sc) => ({
      key: `sc${sc.id}`,
      label: `SCAN#${sc.id} E${sc.execId} [${sc.l},${sc.r}) → ${sc.empty ? '空' : `${sc.keys.length}键`}`,
      mode: 'SCAN',
      actual: sc.actualIntervals,
      semantic: [{ lo: sc.l, hi: sc.r }],
      scopeExtra: sc.granularity === 'bucket',
    }));
    if (scanRows.length) groups.push({ title: '已完成 SCAN 的原谓词 / 实际保护（历史留存）', rows: scanRows });

    const rowCount = groups.reduce((n, g) => n + g.rows.length, 0);
    const height = AX_TOP + groups.length * GROUP_H + rowCount * ROW_H + 34;
    return { groups, height };
  }, [state]);

  let y = AX_TOP + 14;
  return (
    <div className="range-axis-wrap">
      <svg viewBox={`0 0 ${AX_W} ${rows.height}`} className="range-axis-svg" role="img" aria-label="键域 0 到 10000 的范围保护区间轴">
        <defs>
          <pattern id="range-wait-hatch" width="6" height="6" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
            <rect width="6" height="6" fill="rgba(255,180,84,0.18)" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="#ffb454" strokeWidth="2" />
          </pattern>
        </defs>

        {/* 域轴与刻度 */}
        <line x1={AX_L} y1={rows.height - 24} x2={AX_R} y2={rows.height - 24} stroke="#3a4a7a" strokeWidth="1" />
        {Array.from({ length: 11 }, (_, i) => i * 1000).map((t) => (
          <g key={t}>
            <line x1={xOf(t)} y1={rows.height - 28} x2={xOf(t)} y2={rows.height - 20} stroke="#3a4a7a" />
            <text x={xOf(t)} y={rows.height - 8} textAnchor="middle" fontSize={10} fill="#6b78a3" fontFamily="var(--mono)">
              {t}
            </text>
          </g>
        ))}
        <text x={AX_R} y={rows.height - 8} textAnchor="end" fontSize={10} fill="#6b78a3">
          键域端点 10000（键 0..9999）
        </text>

        {rows.groups.map((g) => {
          const headerY = y;
          y += GROUP_H;
          const groupEls: ReactNode[] = [];
          groupEls.push(
            <text key={`gh-${g.title}`} x={8} y={headerY} fontSize={11.5} fontWeight={700} fill="#9fb0d0">
              {g.title}
            </text>,
          );
          for (const row of g.rows) {
            const rowY = y;
            y += ROW_H;
            const barY = rowY - 8;
            const fillOf = (mode: AxisRow['mode']) =>
              mode === 'S' ? 'rgba(70,209,138,0.55)' : mode === 'X' ? 'rgba(255,93,108,0.6)' : mode === 'WAIT' ? 'url(#range-wait-hatch)' : 'rgba(79,140,255,0.5)';
            const strokeOf = (mode: AxisRow['mode']) =>
              mode === 'S' ? '#46d18a' : mode === 'X' ? '#ff5d6c' : mode === 'WAIT' ? '#ffb454' : '#6aa2ff';

            groupEls.push(
              <text key={`lb-${row.key}`} x={8} y={rowY + 3} fontSize={10.5} fill="#c6d2ee" className="axis-label">
                {row.label.length > 30 ? `${row.label.slice(0, 29)}…` : row.label}
              </text>,
            );

            // 原语义区间：空心描边（与实际不同时一目了然地露出扩张部分）
            for (const sem of row.semantic) {
              const x = xOf(sem.lo);
              const w = Math.max(2, xOf(sem.hi) - xOf(sem.lo));
              groupEls.push(
                <rect
                  key={`sem-${row.key}-${sem.lo}`}
                  x={x}
                  y={barY}
                  width={w}
                  height={13}
                  rx={3}
                  fill="none"
                  stroke="#e8edff"
                  strokeWidth={1.2}
                  strokeDasharray="4 3"
                  opacity={0.85}
                />,
              );
            }
            // 实际保护区间：实心
            row.actual.forEach((iv, idx) => {
              const x = xOf(iv.lo);
              const w = Math.max(2, xOf(iv.hi) - xOf(iv.lo));
              groupEls.push(
                <rect
                  key={`act-${row.key}-${idx}`}
                  x={x}
                  y={barY + 1}
                  width={w}
                  height={11}
                  rx={3}
                  fill={fillOf(row.mode)}
                  stroke={strokeOf(row.mode)}
                  strokeWidth={1.4}
                >
                  <title>{`${row.label} 实际保护 [${iv.lo},${iv.hi})`}</title>
                </rect>,
              );
            });
            if (row.scopeExtra) {
              groupEls.push(
                <text key={`ex-${row.key}`} x={AX_R + 4} y={rowY + 3} fontSize={10} fill="#ff9f43" fontWeight={700}>
                  额外
                </text>,
              );
            }
          }
          return <g key={g.title}>{groupEls}</g>;
        })}
      </svg>
      <div className="range-axis-legend">
        <span><i className="ra-swatch ra-sem" />原谓词/语义区间（空心虚线）</span>
        <span><i className="ra-swatch ra-s" />S 共享范围保护</span>
        <span><i className="ra-swatch ra-x" />X 排他区间保护</span>
        <span><i className="ra-swatch ra-wait" />等待申请</span>
        <span><i className="ra-swatch ra-extra" />粗桶额外阻挡</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 扫描记录卡片
// ---------------------------------------------------------------------------

function ScanCard({
  scan,
  state,
  ok,
  problems,
  onLocate,
}: {
  scan: ScanResult;
  state: ExperimentState;
  ok: boolean;
  problems: string[];
  onLocate: (sessionId: string) => void;
}) {
  return (
    <button type="button" className={`scan-card ${scan.empty ? 'scan-card-empty' : ''}`} onClick={() => onLocate(scan.sessionId)} title="点击定位该事务会话，查看脚本 PC 与本事务私有写集">
      <div className="scan-card-head">
        <span className="scan-id">SCAN #{scan.id}</span>
        <span className="scan-who">{sessionName(state, scan.sessionId)} · E{scan.execId} · 脚本第 {scan.line} 行</span>
        <span className={`scan-check ${ok ? 'ok' : 'bad'}`}>{ok ? '✓ 逐键核验通过' : `✗ ${problems.length} 问题`}</span>
      </div>
      <div className="scan-pred-row">
        <span className="scan-pred-label">原谓词</span>
        <code className="predicate-chip">[{scan.l}, {scan.r})</code>
        {scan.varName && <span className="scan-var">→ 变量 {scan.varName}</span>}
        <ScopeBadge scope={scan.granularity === 'bucket' ? 'extra' : 'real'} />
        <span className="scan-mode-tag">{scan.granularity === 'bucket' ? `桶模式 W=${scan.bucketWidth}` : '精确区间'}</span>
      </div>
      <div className="scan-pred-row">
        <span className="scan-pred-label">实际保护</span>
        <IntervalChips intervals={scan.actualIntervals} />
        {scan.bucketIndexes.length > 0 && <span className="muted small">桶下标 {scan.bucketIndexes.join(',')}</span>}
      </div>
      <div className="scan-result-row">
        <span className="scan-pred-label">结果 {scan.keys.length} 键（升序）</span>
        {scan.entries.length === 0 ? (
          <span className="empty-result-badge">空结果 · 谓词保护仍保留到事务结束</span>
        ) : (
          <span className="scan-entry-list">
            {scan.entries.map((e) => (
              <code className="scan-entry" key={e.key}>
                {e.key}={e.value}
              </code>
            ))}
          </span>
        )}
      </div>
      {scan.privateOverlay.length > 0 && (
        <div className="scan-pred-row">
          <span className="scan-pred-label">本事务私写覆盖</span>
          <span className="scan-entry-list">
            {scan.privateOverlay.map((w) => (
              <code className={`scan-entry priv-${w.op}`} key={w.key}>
                {w.key}:{w.op === 'delete' ? '删除' : w.value}
              </code>
            ))}
          </span>
        </div>
      )}
      {!ok && (
        <ul className="scan-problems">
          {problems.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}
      <div className="scan-locate-hint">点击卡片定位该会话 →</div>
    </button>
  );
}

// ---------------------------------------------------------------------------
// 队列边列表
// ---------------------------------------------------------------------------

function EdgeList({ edges }: { edges: WaitEdge[] }) {
  if (edges.length === 0) return <span className="muted small">无</span>;
  return (
    <ul className="range-edge-list">
      {edges.map((e, i) => (
        <li key={i} className={`range-edge edge-${e.scope ?? 'base'}`}>
          <div className="range-edge-line">
            <span className={`edge-reason reason-${e.reason}`}>{e.reason === 'holder-conflict' ? '持锁冲突' : '队列前序'}</span>
            <ScopeBadge scope={e.scope} />
            {e.geometry && <IntervalChips intervals={[e.geometry]} />}
          </div>
          <div className="range-edge-detail">{e.detail}</div>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// 历史区间等待记录
// ---------------------------------------------------------------------------

function RangeWaitHistory({ state }: { state: ExperimentState }) {
  const events = useMemo(
    () =>
      state.trajectory.filter((e: TraceEvent) => e.kind === 'wait-enqueue' && (e.data as { range?: boolean } | undefined)?.range),
    [state.trajectory],
  );
  const counts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const e of events) if (e.sessionId) m[e.sessionId] = (m[e.sessionId] ?? 0) + 1;
    return m;
  }, [events]);

  return (
    <div className="card">
      <div className="card-title">区间等待记录与各事务等待指令数</div>
      <div className="range-count-strip">
        {Object.entries(counts).length === 0 && <span className="muted pad">尚无区间等待。</span>}
        {Object.entries(counts).map(([sid, n]) => (
          <span className="range-count-chip" key={sid} style={{ borderColor: state.sessions.find((x) => x.id === sid)?.color }}>
            {sessionName(state, sid)}：<b>{n}</b> 条区间指令等待
          </span>
        ))}
      </div>
      <ol className="range-history-list">
        {[...events].reverse().map((e) => {
          const data = e.data as { edges?: WaitEdge[]; realCount?: number; extraCount?: number; requestId?: number } | undefined;
          return (
            <li key={e.seq} className="range-history-item">
              <div className="range-history-head">
                <span className="trace-seq">#{e.seq}</span>
                <span className="range-history-who">{sessionName(state, e.sessionId)} · E{e.execId}</span>
                <span className="range-count-tags">
                  <span className="scope-badge scope-real">真正 {data?.realCount ?? data?.edges?.filter((x) => x.scope === 'real').length ?? 0}</span>
                  <span className="scope-badge scope-extra">额外 {data?.extraCount ?? data?.edges?.filter((x) => x.scope === 'extra').length ?? 0}</span>
                </span>
              </div>
              <div className="trace-msg">{e.message}</div>
              {data?.edges && data.edges.length > 0 && <EdgeList edges={data.edges} />}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 主面板
// ---------------------------------------------------------------------------

export function RangePanel({
  state,
  controller,
  onSelectSession,
}: {
  state: ExperimentState;
  controller: LabController;
  onSelectSession: (sessionId: string) => void;
}) {
  const [widthDraft, setWidthDraft] = useState<number>(state.rangeLocks.bucketWidth);
  const checks = useMemo(() => new Map(verifyAllScans(state).map((c) => [c.scanId, c])), [state.scanResults]);
  const rangeQueueCount = state.rangeLocks.queue.length;

  return (
    <div className="panel-scroll range-panel">
      <div className="card">
        <div className="card-title">
          范围保护实现（二选一，引擎同一套交叠/队列/裁决）
          <span className="card-hint">默认精确区间；可切固定宽度桶对照“额外阻挡”</span>
        </div>
        <div className="range-mode-switch">
          <button
            type="button"
            className={`range-mode-card ${state.rangeLocks.granularity === 'precise' ? 'active' : ''}`}
            onClick={() => controller.setRangeMode('precise', widthDraft)}
          >
            <div className="range-mode-name">🎯 精确区间锁</div>
            <div className="range-mode-desc">按半开区间 [lo,hi) 真实交叠判定；端点相接不冲突，互不相交的范围可并行。</div>
          </button>
          <button
            type="button"
            className={`range-mode-card ${state.rangeLocks.granularity === 'bucket' ? 'active' : ''}`}
            onClick={() => controller.setRangeMode('bucket', widthDraft)}
          >
            <div className="range-mode-name">🪣 固定宽度桶</div>
            <div className="range-mode-desc">区间扩张到对齐桶；允许同桶额外等待，但桶并集覆盖原谓词，绝不漏冲突。</div>
          </button>
        </div>
        <div className="bucket-width-row">
          <label htmlFor="bucket-width">桶宽 W（1..10000，域 0..10000）</label>
          <input
            id="bucket-width"
            type="number"
            min={1}
            max={10000}
            value={widthDraft}
            onChange={(e) => {
              const w = Math.max(1, Math.min(10000, Math.floor(Number(e.target.value) || 1)));
              setWidthDraft(w);
              controller.setRangeMode(state.rangeLocks.granularity, w);
            }}
          />
          <span className="muted small">当前粒度：{state.rangeLocks.granularity === 'bucket' ? `桶模式 W=${state.rangeLocks.bucketWidth}` : '精确（桶宽设置将在切到桶时生效）'}</span>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => void controller.newFromScenario(state.templateId ?? 'range-predicate-lock')}
            title="按当前模板新开一个干净实验（用于桶模式对照；当前实验保留在实验库）"
          >
            ↻ 用本场景开新实验
          </button>
        </div>
        <p className="panel-note">
          切换只影响之后的新申请；已授予保护与已入队申请保留申请时的几何快照。每个实验的范围锁/扫描结果独立存储，切换实验、恢复等待队列不会带入其他实验的范围锁。
        </p>
      </div>

      <div className="card">
        <div className="card-title">键域区间轴（0–9999 键 / 端点 10000）</div>
        <RangeAxis state={state} />
      </div>

      <div className="card">
        <div className="card-title">
          范围保护板
          <span className="card-hint">{state.rangeLocks.protections.length} 组持有中 · {rangeQueueCount} 个区间申请等待</span>
        </div>
        {state.rangeLocks.protections.length === 0 && rangeQueueCount === 0 ? (
          <div className="muted pad">暂无范围保护。执行 SCAN / INSERT / DELETE 后，这里显示原谓词与实际保护。</div>
        ) : (
          <div className="range-protection-list">
            {state.rangeLocks.protections.map((p) => (
              <div className={`range-protection-card mode-${p.mode}`} key={p.id}>
                <div className="range-prot-head">
                  <span className={`lock-chip mode-${p.mode}`}>{p.mode} · P#{p.id} · E{p.execId}</span>
                  <span className="range-prot-who">{sessionName(state, p.sessionId)}</span>
                  <span className="range-prot-target">{targetDesc(p.target)}</span>
                  <span className="scan-mode-tag">{p.granularity === 'bucket' ? `桶 W=${p.bucketWidth}` : '精确'}</span>
                </div>
                <div className="range-prot-intervals">
                  <span className="scan-pred-label">实际保护</span>
                  <IntervalChips intervals={p.intervals} />
                  {p.semanticIntervals.some((s, i) => s.lo !== p.intervals[i]?.lo || s.hi !== p.intervals[i]?.hi) && (
                    <>
                      <span className="scan-pred-label">原语义</span>
                      <IntervalChips intervals={p.semanticIntervals} className="semantic-chips" />
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {rangeQueueCount > 0 && (
          <div className="range-queue-block">
            <div className="card-subtitle">区间 FIFO 等待队列（持有者 + 前序请求均计为阻挡）</div>
            {state.rangeLocks.queue.map((q, i) => (
              <div className="range-queue-card" key={q.id}>
                <div className="range-prot-head">
                  <span className="queue-chip">#{i + 1} Q#{q.id} · E{q.execId} {q.mode}{q.isUpgrade ? ' 升级' : ''} · PC{q.atPc + 1} · 申请序 {q.enqueueSeq}</span>
                  <span className="range-prot-who">{sessionName(state, q.sessionId)}</span>
                  {q.ageCheck && (
                    <span className={`age-tag ${q.ageCheck.allowedToWait ? 'age-ok' : 'age-die'}`}>
                      t{q.ageCheck.requesterStamp}{q.ageCheck.allowedToWait ? ' 可等' : ' 应死'}
                    </span>
                  )}
                </div>
                <div className="range-prot-intervals">
                  <span className="scan-pred-label">申请区间</span>
                  <IntervalChips intervals={q.intervals} />
                </div>
                <EdgeList edges={q.edges} />
              </div>
            ))}
          </div>
        )}
      </div>

      <RangeWaitHistory state={state} />

      <div className="card">
        <div className="card-title">
          SCAN 谓词结果（独立留存 · 点击追踪原范围与本事务私写）
          <span className="card-hint">{state.scanResults.length} 次扫描</span>
        </div>
        {state.scanResults.length === 0 ? (
          <div className="muted pad">还没有 SCAN 结果。载入「范围谓词锁」场景或在脚本中编写 <code>SCAN l r -&gt; 变量</code>。</div>
        ) : (
          <div className="scan-card-list">
            {[...state.scanResults].reverse().map((sc) => {
              const check = checks.get(sc.id);
              return (
                <ScanCard
                  key={sc.id}
                  scan={sc}
                  state={state}
                  ok={check?.ok ?? true}
                  problems={check?.problems ?? []}
                  onLocate={onSelectSession}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
