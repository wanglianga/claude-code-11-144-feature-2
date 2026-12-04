// 左侧栏：实验（IndexedDB 中的多个实验）、场景模板载入、会话列表与新建、持久化状态

import { useState } from 'react';
import { useLabState, type LabController } from './controller';
import { SCENARIOS } from '../engine/scenarios';

export function Sidebar({
  controller,
  selectedSessionId,
  onSelectSession,
}: {
  controller: LabController;
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
}) {
  const state = useLabState(controller);
  const [tplId, setTplId] = useState(SCENARIOS[0].id);
  const [newName, setNewName] = useState('');
  const [showNewExp, setShowNewExp] = useState(false);
  const [blankName, setBlankName] = useState('我的并发实验');

  const createSession = () => {
    const name = newName.trim() || `会话 ${state.sessions.length + 1}`;
    const id = controller.createSession(name);
    setNewName('');
    onSelectSession(id);
  };

  return (
    <aside className="sidebar">
      <section className="side-section">
        <h2 className="side-title">实验库（IndexedDB）</h2>
        <div className="tpl-loader">
          <select value={tplId} onChange={(e) => setTplId(e.target.value)} aria-label="选择教学场景模板">
            {SCENARIOS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          <button
            className="btn btn-primary btn-small"
            onClick={() => {
              void controller.newFromScenario(tplId).then(() => {
                const first = controller.state.sessions[0];
                if (first) onSelectSession(first.id);
              });
            }}
          >
            载入为新实验
          </button>
        </div>
        <button className="btn btn-ghost btn-small btn-block" onClick={() => setShowNewExp((v) => !v)}>
          ＋ 空白实验
        </button>
        {showNewExp && (
          <div className="inline-form">
            <input value={blankName} onChange={(e) => setBlankName(e.target.value)} aria-label="空白实验名称" />
            <button
              className="btn btn-primary btn-small"
              onClick={() => {
                void controller.newBlankExperiment(blankName.trim() || '空白实验').then(() => {
                  setShowNewExp(false);
                  const first = controller.state.sessions[0];
                  if (first) onSelectSession(first.id);
                });
              }}
            >
              创建
            </button>
          </div>
        )}

        <ul className="exp-list">
          {controller.metas.map((m) => (
            <li key={m.id} className={`exp-item ${m.id === state.id ? 'active' : ''}`}>
              <button
                className="exp-open"
                onClick={() => {
                  void controller.openExperiment(m.id).then(() => {
                    const first = controller.state.sessions[0];
                    if (first) onSelectSession(first.id);
                  });
                }}
                title={`策略：${m.policy === 'deadlock' ? '检环裁决' : 'Wait-Die'}；会话 ${m.sessionCount}；提交 #${m.commitSeq}`}
              >
                <span className="exp-name">{m.name}</span>
                <span className="exp-meta">
                  {m.policy === 'deadlock' ? '检环' : 'wait-die'} · {m.sessionCount} 会话 · 提交 {m.commitSeq}
                </span>
              </button>
              <button
                className="exp-del"
                title="删除该实验的四个切片"
                onClick={() => {
                  if (confirm(`确定删除实验「${m.name}」及其全部本地状态？`)) void controller.removeExperiment(m.id);
                }}
              >
                ×
              </button>
            </li>
          ))}
          {controller.metas.length === 0 && <li className="muted small pad">正在读取本地实验…</li>}
        </ul>
      </section>

      <section className="side-section">
        <h2 className="side-title">会话（逻辑事务）</h2>
        <ul className="session-list">
          {state.sessions.map((s) => {
            const e = s.currentExecId != null ? state.executions[s.currentExecId] : undefined;
            const statusCls = !e ? 'dot-idle' : e.status === 'waiting' ? 'dot-waiting' : e.status === 'aborted' ? 'dot-aborted' : e.status === 'committed' ? 'dot-committed' : 'dot-running';
            return (
              <li key={s.id}>
                <button
                  className={`session-item ${selectedSessionId === s.id ? 'active' : ''}`}
                  onClick={() => onSelectSession(s.id)}
                >
                  <span className="session-dot" style={{ background: s.color }} />
                  <span className="session-item-body">
                    <span className="session-item-name">{s.name}</span>
                    <span className="session-item-meta">
                      <i className={`status-dot ${statusCls}`} />
                      {e ? `执行 #${e.execId} · t=${e.startStamp} · ${e.status}` : '未开始'}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="inline-form">
          <input
            value={newName}
            placeholder="新会话名称（如：学员丙）"
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && createSession()}
            aria-label="新会话名称"
          />
          <button className="btn btn-primary btn-small" onClick={createSession}>
            ＋ 新建
          </button>
        </div>
      </section>

      <section className="side-section storage-status">
        <h2 className="side-title">本地持久化</h2>
        <div className={`save-line save-${controller.saveStatus}`}>
          <span className={`save-dot save-dot-${controller.saveStatus}`} />
          {controller.saveStatus === 'saved' && `已写入 IndexedDB 四切片${controller.lastSavedAt ? `（${new Date(controller.lastSavedAt).toLocaleTimeString()}）` : ''}`}
          {controller.saveStatus === 'saving' && '正在保存…'}
          {controller.saveStatus === 'error' && `保存失败：${controller.saveError ?? ''}`}
          {controller.saveStatus === 'idle' && '就绪'}
        </div>
        <div className="muted small">表状态 / 会话私有状态 / 锁队列 / 运行轨迹分库存储；刷新页面后自动恢复。</div>
      </section>
    </aside>
  );
}
