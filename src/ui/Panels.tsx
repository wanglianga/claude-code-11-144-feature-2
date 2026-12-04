// 右侧页签：数据表+提交溯源、运行轨迹、裁决解释与实验管理（策略/导出导入/重放/持久化）

import { useEffect, useRef, useState } from 'react';
import { useLabState, type LabController } from './controller';
import type { ExperimentState, TraceEvent, TraceKind } from '../engine/types';

function downloadText(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// 数据表 + 提交溯源
// ---------------------------------------------------------------------------

export function TablePanel({ state }: { state: ReturnType<typeof useLabState> }) {
  const keys = Array.from(new Set([...Object.keys(state.initialTable), ...Object.keys(state.values)])).map(Number).sort((a, b) => a - b);
  return (
    <div className="panel-scroll">
      <div className="card">
        <div className="card-title">已提交数据表（虚构整数键 → 整数映射）</div>
        <p className="panel-note">不连接真实数据库；只有 COMMIT 原子合并的写集才会出现在这里。</p>
        <table className="data-table table-main">
          <thead>
            <tr><th>键</th><th>别名</th><th>当前值</th><th>最近提交</th></tr>
          </thead>
          <tbody>
            {keys.map((k) => {
              const v = state.values[String(k)];
              const hist = state.provenance[String(k)] ?? [];
              const last = hist[hist.length - 1];
              return (
                <tr key={k}>
                  <td className="mono strong">{k}</td>
                  <td><span className="key-chip">{state.keyLabels[String(k)] ?? '—'}</span></td>
                  <td className="num strong">{v === undefined ? <span className="missing-badge">缺失</span> : v}</td>
                  <td className="small">
                    {last ? (
                      <span className="source-chip src-committed">#{last.commitSeq} · 执行#{last.execId}</span>
                    ) : (
                      <span className="source-chip src-initial">初表 #0</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="card-title">提交溯源（每次值来自哪次提交）</div>
        {state.commits.length === 0 && <div className="muted pad">还没有任何提交。</div>}
        <div className="provenance-list">
          {[...state.commits].reverse().map((c) => {
            const sess = state.sessions.find((s) => s.id === c.sessionId);
            return (
              <div className="commit-card" key={c.commitSeq}>
                <div className="commit-head">
                  <span className="commit-seq">提交 #{c.commitSeq}</span>
                  <span className="commit-who">{sess?.name ?? c.sessionId} · 执行 #{c.execId} · 开始戳 t={c.startStamp}</span>
                </div>
                <ul className="commit-writes">
                  {c.writes.map((w) => (
                    <li key={w.key}>
                      键 {w.key}{state.keyLabels[String(w.key)] ? `（${state.keyLabels[String(w.key)]}）` : ''}：
                      <span className={w.from === null ? 'missing-badge' : 'num'}>{w.from === null ? '缺失' : w.from}</span>
                      → <span className="num strong">{w.to}</span>
                    </li>
                  ))}
                  {c.writes.length === 0 && <li className="muted">空写集提交</li>}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 运行轨迹
// ---------------------------------------------------------------------------

const TRACE_LABEL: Record<TraceKind, string> = {
  'experiment-created': '实验创建',
  'session-created': '会话创建',
  'script-edited': '脚本编辑',
  restart: '重启',
  begin: 'BEGIN',
  'get-committed': '读已提交',
  'get-missing': '读缺失',
  'get-self': '读自写',
  'scan-result': 'SCAN 结果',
  'lock-granted': '锁授予',
  'lock-upgrade-granted': '升级授予',
  'wait-enqueue': '进入等待',
  'wait-granted': 'FIFO 唤醒',
  'wait-cancelled': '等待撤销',
  'put-private': '私有写',
  'insert-private': '私有插入',
  'delete-private': '私有删除',
  'instr-rejected': '指令前置失败',
  'range-mode-changed': '范围粒度切换',
  'expr-rejected': '表达式拒绝',
  commit: 'COMMIT',
  abort: 'ABORT',
  'cycle-detected': '检环',
  'waitdie-decision': 'Wait-Die 裁决',
  'victim-abort': '受害者中止',
  'stale-event': '失效事件',
  info: '信息',
};

const FILTERS: { key: string; label: string; kinds?: TraceKind[] }[] = [
  { key: 'all', label: '全部' },
  { key: 'lock', label: '锁/等待', kinds: ['lock-granted', 'lock-upgrade-granted', 'wait-enqueue', 'wait-granted', 'wait-cancelled', 'stale-event'] },
  {
    key: 'txn',
    label: '事务',
    kinds: [
      'begin', 'get-committed', 'get-missing', 'get-self', 'scan-result',
      'put-private', 'insert-private', 'delete-private', 'instr-rejected', 'expr-rejected',
      'range-mode-changed', 'commit', 'abort', 'restart', 'script-edited',
    ],
  },
  { key: 'judge', label: '裁决', kinds: ['cycle-detected', 'waitdie-decision', 'victim-abort'] },
];

export function TracePanel({ state }: { state: ExperimentState }) {
  const [filter, setFilter] = useState('all');
  const scrollRef = useRef<HTMLDivElement>(null);
  const active = FILTERS.find((f) => f.key === filter)!;
  const events = active.kinds ? state.trajectory.filter((e) => active.kinds!.includes(e.kind)) : state.trajectory;

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.trajectory.length, filter]);

  return (
    <div className="trace-panel">
      <div className="tab-filters">
        {FILTERS.map((f) => (
          <button key={f.key} className={`filter-btn ${filter === f.key ? 'active' : ''}`} onClick={() => setFilter(f.key)}>
            {f.label}
          </button>
        ))}
        <span className="trace-count">{events.length} 事件</span>
      </div>
      <div className="trace-scroll" ref={scrollRef}>
        <ol className="trace-list">
          {events.map((e: TraceEvent) => (
            <li key={e.seq} className={`trace-event trace-${e.kind}`}>
              <div className="trace-line">
                <span className="trace-seq">#{e.seq}</span>
                <span className="trace-kind">{TRACE_LABEL[e.kind]}</span>
                {e.execId != null && <span className="trace-exec">E{e.execId}</span>}
              </div>
              <div className="trace-msg">{e.message}</div>
              {e.data != null && (
                <details className="trace-data">
                  <summary>结构化数据</summary>
                  <pre>{JSON.stringify(e.data, null, 2)}</pre>
                </details>
              )}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 实验 / 裁决 / 持久化 / 导出导入
// ---------------------------------------------------------------------------

const STORE_LABELS: Record<string, string> = {
  experiments: '实验元数据',
  slice_committed: '① 已提交表切片',
  slice_private: '② 会话私有状态切片',
  slice_locks: '③ 记录锁队列切片',
  slice_trajectory: '④ 运行轨迹/操作日志切片',
  slice_ranges: '⑤ 范围锁/扫描结果切片',
};

export function LabPanel({ controller }: { controller: LabController }) {
  const state = useLabState(controller);
  const [importText, setImportText] = useState('');
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [importErr, setImportErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const lastCycle = [...state.trajectory].reverse().find((e) => e.kind === 'cycle-detected');
  const lastWaitDie = [...state.trajectory].reverse().find((e) => e.kind === 'waitdie-decision');
  const report = controller.replayReport;

  const onImportFile = async (file: File) => {
    const text = await file.text();
    setImportText(text);
    await doImport(text);
  };

  const doImport = async (text: string) => {
    setImportErr(null);
    setImportMsg(null);
    try {
      const r = await controller.importBundleText(text);
      setImportMsg(r.consistent ? `重放校验通过：${r.replayed.commitCount} 次提交、${r.replayed.executionCount} 个执行、${r.replayed.eventCount} 个事件，界面与重放结果一致。` : `重放发现 ${r.diffs.length} 处差异`);
    } catch (e) {
      setImportErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="panel-scroll lab-panel">
      <div className="card">
        <div className="card-title">并发裁决机制（可切换，仅影响之后的阻塞裁决）</div>
        <div className="policy-cards">
          <button
            className={`policy-card ${state.policy === 'deadlock' ? 'active' : ''}`}
            onClick={() => controller.setPolicy('deadlock')}
          >
            <div className="policy-name">🕸️ 等待图检环</div>
            <div className="policy-desc">实时构造 Wait-For 边（含持锁冲突 + FIFO 队列前序依赖），检出环后按稳定规则选受害者：环上开始戳最大（最年轻）者，同戳取最大执行号；中止并释放锁后级联唤醒。</div>
          </button>
          <button
            className={`policy-card ${state.policy === 'wait-die' ? 'active' : ''}`}
            onClick={() => controller.setPolicy('wait-die')}
          >
            <div className="policy-name">⏳ Wait-Die 开始戳</div>
            <div className="policy-desc">老事务（t 小）可等待新事务；新事务遇到更老阻挡者立即中止回退。每次申请记录全部依赖目标的年龄比较；等待边严格从老戳指向新戳，结构上无环。</div>
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-title">依赖与受害者解释</div>
        {state.lastAdjudication && (
          <div className="adjudication-box">
            <div className="adjud-rule">裁决规则：{state.lastAdjudication.rule}</div>
            {state.lastAdjudication.cycles.length > 0 && (
              <div className="adjud-cycles">
                环：{state.lastAdjudication.cycles.map((c) => `${c.join(' → ')} → ${c[0]}`).join('；')}
              </div>
            )}
            {state.lastAdjudication.victimExecIds.length > 0 && (
              <div className="adjud-victim">本轮受害者执行：{state.lastAdjudication.victimExecIds.map((v) => `#${v}`).join('、')}</div>
            )}
            {state.lastAdjudication.messages.map((m, i) => (
              <div className="adjud-msg" key={i}>{m}</div>
            ))}
          </div>
        )}
        {lastCycle && (
          <details className="edge-details" open>
            <summary>最近检环的全部依赖边（裁决前快照）</summary>
            <ul>
              {((lastCycle.data as { edges?: { detail: string }[] })?.edges ?? []).map((e, i) => (
                <li key={i}>{e.detail}</li>
              ))}
            </ul>
          </details>
        )}
        {lastWaitDie && (
          <details className="edge-details" open>
            <summary>最近 Wait-Die 年龄比较</summary>
            <pre>{JSON.stringify((lastWaitDie.data as { ageCheck?: unknown })?.ageCheck, null, 2)}</pre>
            <div className="muted small">{lastWaitDie.message}</div>
          </details>
        )}
        {!state.lastAdjudication && !lastCycle && !lastWaitDie && (
          <div className="muted pad">尚未发生阻塞裁决。按引导制造反向加锁时序或单向等待后，这里会解释每一条依赖边与受害者选择。</div>
        )}
      </div>

      <div className="card">
        <div className="card-title">导出 / 导入 / 重放</div>
        <p className="panel-note">导出包包含：输入（初表、别名、策略、脚本）、逐步操作日志、完整状态 JSON 快照。导入后从初表按操作日志重放并与快照逐切片比对。</p>
        <div className="button-row wrap">
          <button className="btn btn-primary btn-small" onClick={() => downloadText(`txn-lab-${state.id}-export.json`, controller.exportBundleText())}>
            ⬇ 导出实验包（输入+操作+状态）
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => downloadText(`txn-lab-${state.id}-state.json`, controller.exportStateJsonText())}>
            ⬇ 导出当前状态 JSON
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => void controller.runReplayCheck()}>
            🔁 从操作日志重放校验
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => fileRef.current?.click()}>
            📂 导入导出包
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = '';
            }}
          />
        </div>
        <textarea
          className="import-textarea"
          placeholder="或粘贴导出包 JSON 后点「导入粘贴内容」"
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          rows={4}
        />
        <button className="btn btn-ghost btn-small" disabled={!importText.trim()} onClick={() => void doImport(importText)}>
          导入粘贴内容并重放
        </button>
        {report && (
          <div className={`replay-report ${report.consistent ? 'ok' : 'bad'}`}>
            {report.consistent ? '✅ 重放与快照一致' : `❌ 重放不一致（${report.diffs.length} 处）`}
            <div className="replay-stats">
              提交 {report.replayed.commitCount} · 执行 {report.replayed.executionCount}（中止 {report.replayed.abortedExecs.join(',') || '无'} / 提交 {report.replayed.committedExecs.join(',') || '无'}）· 事件 {report.replayed.eventCount} · 记录等待 {report.replayed.waitingCount} · 区间等待 {report.replayed.rangeWaitingCount} · SCAN {report.replayed.scanCount}（逐键核验 {report.scanChecks.filter((c) => c.ok).length}/{report.scanChecks.length} 通过）
            </div>
            {report.scanChecks.some((c) => !c.ok) && (
              <ul className="diff-list">
                {report.scanChecks.filter((c) => !c.ok).flatMap((c) => c.problems.map((p) => <li key={`${c.scanId}-${p}`}>{p}</li>))}
              </ul>
            )}
            {!report.consistent && (
              <ul className="diff-list">{report.diffs.slice(0, 12).map((d, i) => <li key={i}>{d}</li>)}</ul>
            )}
          </div>
        )}
        {importMsg && <div className="replay-report ok">{importMsg}</div>}
        {importErr && <div className="replay-report bad">导入失败：{importErr}</div>}
      </div>

      <div className="card">
        <div className="card-title">IndexedDB 四切片保存情况</div>
        {controller.stats ? (
          <table className="data-table">
            <thead><tr><th>对象存储（切片）</th><th>记录</th><th>序列化大小</th></tr></thead>
            <tbody>
              {Object.entries(controller.stats).map(([store, st]) => (
                <tr key={store}>
                  <td className="small">{STORE_LABELS[store] ?? store}</td>
                  <td className="num">{st.records}</td>
                  <td className="num small">{st.bytes} B</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="muted pad">统计加载中…</div>
        )}
        <p className="panel-note">刷新页面后应用会从四个切片拼装恢复；也可用导出包在任意浏览器/会话中从初表重放复现。</p>
      </div>
    </div>
  );
}
