// 会话脚本页：脚本编辑 + 逐行程序计数器进度 + 单步/主动中止/重启 +
// 局部变量（含读来源）与私有写集检视。所有操作都通过 LabController → applyAction。

import { useEffect, useMemo, useState } from 'react';
import { useLabState, type LabController } from './controller';
import { describeInstr, parseScript } from '../engine/script';
import type { Execution, StepOutcome } from '../engine/types';

function statusPill(e: Execution | undefined): { text: string; cls: string } {
  if (!e) return { text: '未启动', cls: 'pill-idle' };
  switch (e.status) {
    case 'ready':
      return { text: `就绪 · 执行 #${e.execId}`, cls: 'pill-idle' };
    case 'running':
      return { text: `运行中 · 执行 #${e.execId}`, cls: 'pill-running' };
    case 'waiting':
      return { text: `等待锁 · 执行 #${e.execId}`, cls: 'pill-waiting' };
    case 'committed':
      return { text: `已提交 · 执行 #${e.execId} / 提交 #${e.commitSeq}`, cls: 'pill-committed' };
    case 'aborted':
      return { text: `已中止 · 执行 #${e.execId}`, cls: 'pill-aborted' };
  }
}

function sourceText(src: NonNullable<Execution['locals'][string]['source']>): { text: string; cls: string } {
  switch (src.kind) {
    case 'initial':
      return { text: `读自初表 键${src.key}（提交 #0）`, cls: 'src-initial' };
    case 'missing':
      return { text: `键 ${src.key} 不存在 → 缺失值`, cls: 'src-missing' };
    case 'committed':
      return { text: `读自已提交 提交 #${src.commitSeq}（执行 #${src.execId}）`, cls: 'src-committed' };
    case 'self':
      return { text: `读自本事务私有写（执行 #${src.execId}）`, cls: 'src-self' };
    case 'scan':
      return { text: `来自 SCAN #${src.scanId} 的键值集合（见右侧「范围锁/扫描」）`, cls: 'src-scan' };
  }
}

function OutcomeBanner({ outcome }: { outcome: StepOutcome | undefined }) {
  if (!outcome) return null;
  const cls = outcome.ok ? `outcome-${outcome.kind}` : 'outcome-error';
  const icon = outcome.ok ? (outcome.kind === 'blocked' ? '⏳' : outcome.kind === 'aborted' ? '⛔' : outcome.kind === 'committed' ? '✅' : '▶') : '⚠️';
  return (
    <div className={`outcome-banner ${cls}`} role="status">
      <span className="outcome-icon">{icon}</span>
      <span>{outcome.message}</span>
    </div>
  );
}

export function SessionPanel({ controller, sessionId }: { controller: LabController; sessionId: string }) {
  const state = useLabState(controller);
  const session = state.sessions.find((s) => s.id === sessionId);
  const [draft, setDraft] = useState(session?.scriptText ?? '');
  const [nameDraft, setNameDraft] = useState(session?.name ?? '');

  // 切换会话或切换实验时重置编辑器草稿
  useEffect(() => {
    setDraft(session?.scriptText ?? '');
    setNameDraft(session?.name ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, state.id]);

  const parsed = useMemo(() => parseScript(draft), [draft]);
  const exec = session?.currentExecId != null ? state.executions[session.currentExecId] : undefined;
  const progressScript = exec?.script ?? session?.script ?? [];
  const pill = statusPill(exec);

  if (!session) {
    return (
      <div className="panel-empty">
        <p>请在左侧选择一个会话，或新建会话。</p>
      </div>
    );
  }

  const canStep = !exec || exec.status === 'ready' || exec.status === 'running';
  const canAbort = !!exec && (exec.status === 'ready' || exec.status === 'running' || exec.status === 'waiting');
  const canRestart = !!exec && (exec.status === 'aborted' || exec.status === 'committed');
  const outcome = state.lastOutcome?.sessionId === session.id ? state.lastOutcome : undefined;
  const snapshotMismatch = !!exec && exec.scriptVersion !== session.scriptVersion;

  const commitName = () => {
    const v = nameDraft.trim();
    if (v && v !== session.name) controller.renameSession(session.id, v);
    else setNameDraft(session.name);
  };

  const lineState = (index: number): { cls: string; mark: string } => {
    if (!exec) return { cls: 'line-future', mark: '' };
    if (exec.status === 'aborted') {
      if (index === exec.pc) return { cls: 'line-aborted', mark: '⛔' };
      if (index < exec.pc) return { cls: 'line-done', mark: '✓' };
      return { cls: 'line-future', mark: '' };
    }
    if (exec.status === 'committed') return { cls: 'line-done', mark: '✓' };
    if (index < exec.pc) return { cls: 'line-done', mark: '✓' };
    if (index === exec.pc) {
      if (exec.status === 'waiting') return { cls: 'line-blocked', mark: '⏸' };
      return { cls: 'line-current', mark: '▶' };
    }
    return { cls: 'line-future', mark: '' };
  };

  const locals = Object.values(exec?.locals ?? {});
  const writes = Object.values(exec?.writeSet ?? {}).sort((a, b) => a.key - b.key);
  const scanById = new Map(state.scanResults.map((sc) => [sc.id, sc]));
  const execScans = (exec?.scanIds ?? [])
    .map((id) => scanById.get(id))
    .filter((sc): sc is NonNullable<typeof sc> => !!sc)
    .sort((a, b) => a.id - b.id);

  const renderCellValue = (v: (typeof locals)[number]['value']) => {
    if (v.kind === 'int') return <span className="num">{v.value}</span>;
    if (v.kind === 'missing') return <span className="missing-badge">缺失值</span>;
    const sc = scanById.get(v.scanId);
    return (
      <span className="scan-var-badge" title={`SCAN #${v.scanId}：[${sc?.l},${sc?.r})，${sc?.keys.length ?? 0} 个键`}>
        扫描集合 · {sc?.keys.length ?? 0} 键
      </span>
    );
  };

  const renderExpr = (w: (typeof writes)[number]) => {
    if (w.op === 'delete') return <span className="delete-tombstone">DELETE 墓碑</span>;
    const e = w.expr;
    if (!e) return <span className="muted">—</span>;
    if (e.kind === 'lit') return `字面量 ${e.value}`;
    return `${e.varName} ${e.delta >= 0 ? '+' : '-'} ${Math.abs(e.delta)}`;
  };

  return (
    <section className="session-panel">
      <header className="session-head">
        <span className="session-color-bar" style={{ background: session.color }} />
        <div className="session-title-wrap">
          <input
            className="session-name-input"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
            aria-label="会话名称"
          />
          <div className="session-meta">
            <span className={`pill ${pill.cls}`}>{pill.text}</span>
            <span className="meta-chip">逻辑事务开始戳 t={session.startStamp ?? '—'}{exec && exec.restartOf != null ? `（重启沿用，上一执行 #${exec.restartOf}）` : ''}</span>
            <span className="meta-chip">脚本 v{session.scriptVersion}{exec ? ` · 运行快照 v${exec.scriptVersion}` : ''}</span>
          </div>
        </div>
      </header>

      <div className="session-controls">
        <button
          className="btn btn-primary btn-step"
          disabled={!canStep}
          onClick={() => controller.step(session.id)}
          title="手动推进该会话的一条指令；阻塞时 PC 不越过该指令"
        >
          ▶ 单步执行一条指令
        </button>
        <button className="btn btn-danger" disabled={!canAbort} onClick={() => controller.abort(session.id)} title="立即中止当前执行（等待中也可主动提前回退）">
          ⛔ 主动中止
        </button>
        <button className="btn btn-warn" disabled={!canRestart} onClick={() => controller.restart(session.id)} title="以新执行编号重跑，保留逻辑事务原开始戳">
          ↻ 重新启动
        </button>
        <button className="btn btn-ghost" onClick={() => controller.runToBlock(session.id)} title="连续单步直到阻塞或结束（每步仍是一条指令）">
          ⏩ 运行到阻塞/结束
        </button>
      </div>

      <OutcomeBanner outcome={outcome} />

      {exec?.status === 'waiting' && (
        <div className="waiting-hint">
          ⏳ 该会话阻塞在第 {exec.pc + 1} 条指令（PC={exec.pc}）。请切换到阻挡者会话点「单步」推进其 COMMIT/ABORT，或对本会话点「主动中止」。
        </div>
      )}
      {exec?.status === 'running' && exec.blockedPc === exec.pc && (
        <div className="resume-hint">
          🔓 第 {exec.pc + 1} 条指令等待的锁已按 FIFO 授予（阻塞期间 PC 未越过该指令）。请再点一次「单步执行一条指令」完成它，原申请继续。
        </div>
      )}

      <div className="script-grid">
        <div className="script-progress card">
          <div className="card-title">
            执行进度（程序计数器 PC）
            <span className="card-hint">高亮=当前指令；琥珀脉冲=阻塞中；✓=已完成</span>
          </div>
          <ol className="instr-list">
            {progressScript.map((ins, i) => {
              const st = lineState(i);
              return (
                <li key={`${ins.line}-${i}`} className={`instr-line ${st.cls}`} title={describeInstr(ins)}>
                  <span className="instr-mark">{st.mark || i + 1}</span>
                  <span className="instr-kind" data-kind={ins.kind}>{ins.kind}</span>
                  <span className="instr-raw">{ins.raw}</span>
                </li>
              );
            })}
            {progressScript.length === 0 && <li className="muted pad">尚无有效脚本，请在右侧编辑器编写。</li>}
          </ol>
        </div>

        <div className="script-editor-card card">
          <div className="card-title">
            脚本编辑器（DSL）
            <span className="card-hint">
              {parsed.errors.length === 0 ? `✓ ${parsed.instructions.length} 条有效指令` : `✗ ${parsed.errors.length} 处错误（运行沿用上次有效脚本 v${session.scriptVersion}）`}
            </span>
          </div>
          <textarea
            className="script-editor"
            value={draft}
            spellCheck={false}
            onChange={(e) => {
              setDraft(e.target.value);
              controller.editScript(session.id, e.target.value);
            }}
            aria-label="脚本编辑区"
          />
          {parsed.errors.length > 0 && (
            <ul className="script-errors">
              {parsed.errors.slice(0, 6).map((er, i) => (
                <li key={i}>第 {er.line} 行：{er.message}</li>
              ))}
            </ul>
          )}
          {snapshotMismatch && (
            <div className="snapshot-notice">
              当前执行 #{exec!.execId} 使用启动时的脚本快照 v{exec!.scriptVersion}；编辑器已是 v{session.scriptVersion}。
              中途改脚本<strong>不会篡改已运行指令</strong>，新脚本只在「重新启动」后的下一执行生效。
            </div>
          )}
          <div className="dsl-help">
            语法：<code>BEGIN</code> · <code>GET 键 -&gt; 变量</code> · <code>SCAN l r [-&gt; 变量]</code>（[l,r)，0≤l&lt;r≤10000）·{' '}
            <code>INSERT 键 = 整数/变量</code>（键不存在才成功）· <code>DELETE 键</code>（存在才删除）· <code>PUT 键 = 整数/变量[+|-常数]</code> · <code>COMMIT</code> · <code>ABORT</code>；<code>#</code> 为注释。
          </div>
        </div>
      </div>

      <div className="state-grid">
        <div className="card">
          <div className="card-title">局部变量</div>
          {locals.length === 0 ? (
            <div className="muted pad">尚未执行 GET，局部变量为空。</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr><th>变量</th><th>值</th><th>来源（每次读来自哪次提交/自写）</th></tr>
              </thead>
              <tbody>
                {locals.map((v) => (
                  <tr key={v.name}>
                    <td className="mono strong">{v.name}</td>
                    <td>{renderCellValue(v.value)}</td>
                    <td>{v.source && <span className={`source-chip ${sourceText(v.source).cls}`}>{sourceText(v.source).text}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <div className="card-title">私有写集（提交前不可见）</div>
          {writes.length === 0 ? (
            <div className="muted pad">尚无 PUT 成功写入私有集。</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr><th>键</th><th>私有值</th><th>表达式</th><th>状态</th></tr>
              </thead>
              <tbody>
                {writes.map((w) => (
                  <tr key={w.key} className={exec?.status === 'aborted' ? 'row-discarded' : ''}>
                    <td className="mono">{w.key}</td>
                    <td className="num strong">
                      {w.op === 'delete' ? (
                        <span className="delete-tombstone">删除（墓碑）</span>
                      ) : (
                        <>
                          {w.value}
                          {w.op === 'insert' && <span className="op-tag op-insert">INSERT</span>}
                          {w.op === 'put' && <span className="op-tag op-put">PUT</span>}
                        </>
                      )}
                    </td>
                    <td className="mono small">{renderExpr(w)}</td>
                    <td>
                      {exec?.status === 'committed' ? (
                        <span className="state-tag tag-committed">已提交 #{exec.commitSeq}</span>
                      ) : exec?.status === 'aborted' ? (
                        <span className="state-tag tag-aborted">已中止·丢弃</span>
                      ) : (
                        <span className="state-tag tag-private">私有·未提交</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {execScans.length > 0 && (
        <div className="card session-scans-card">
          <div className="card-title">
            本事务的 SCAN 谓词结果（{execScans.length} 次）
            <span className="card-hint">原范围 / 实际保护 / 逐键结果；完整追踪见右侧「范围锁 / 扫描」页签</span>
          </div>
          <div className="session-scan-list">
            {execScans.map((sc) => (
              <div className="session-scan-row" key={sc.id}>
                <span className="scan-id">SCAN #{sc.id}</span>
                <code className="predicate-chip">[{sc.l}, {sc.r})</code>
                <span className="scan-mode-tag">{sc.granularity === 'bucket' ? `桶 W=${sc.bucketWidth} → ${sc.actualIntervals.map((i) => `[${i.lo},${i.hi})`).join('+')}` : '精确保护'}</span>
                <span className="scan-entry-list">
                  {sc.entries.length === 0 ? (
                    <span className="empty-result-badge">空集（谓词保护保留至结束）</span>
                  ) : (
                    sc.entries.map((e) => (
                      <code className="scan-entry" key={e.key}>{e.key}={e.value}</code>
                    ))
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {exec?.status === 'aborted' && (
        <div className="card aborted-work-card">
          <div className="card-title">⛔ 中止前已执行的工作（回退证据）</div>
          <p className="abort-reason">裁决/中止原因：{exec.abortReason}</p>
          <ul className="work-list">
            <li>已完整执行指令数：<b>{exec.stepsExecuted}</b>（PC 停在第 {exec.pc + 1} 条）</li>
            <li>读取到的局部变量：{locals.map((v) => `${v.name}=${v.value.kind === 'int' ? v.value.value : '缺失'}`).join('，') || '无'}</li>
            <li>中止前私有写入：{writes.map((w) => `键${w.key}=${w.value}`).join('，') || '无'} —— 这些值<b>没有</b>进入已提交表，回退不会改掉任何人的已提交值。</li>
          </ul>
          <button className="btn btn-warn" onClick={() => controller.restart(session.id)}>↻ 重新启动（新执行编号 #{(state.seq.exec) + 1} 起，沿用 t={session.startStamp}）</button>
        </div>
      )}
    </section>
  );
}
