// 时序引导条：按场景模板给出可勾选的手动操作序列（勾选状态由真实状态/轨迹推导，
// 不是播放脚本）；并根据当前状态给出“下一步单步建议”，只建议、不代执行。

import { useMemo } from 'react';
import { useLabState, type LabController } from './controller';
import { getScenario } from '../engine/scenarios';
import type { ExperimentState } from '../engine/types';

function hasEvent(
  s: ExperimentState,
  sessionId: string,
  kind?: string,
  key?: number,
  predicate?: (data: unknown) => boolean,
): boolean {
  return s.trajectory.some(
    (e) =>
      e.sessionId === sessionId &&
      (!kind || e.kind === kind) &&
      (key === undefined || e.key === key) &&
      (!predicate || predicate(e.data)),
  );
}

function sessionAborted(s: ExperimentState, sid: string, reasonIncludes?: string): boolean {
  return Object.values(s.executions).some(
    (e) => e.sessionId === sid && e.status === 'aborted' && (!reasonIncludes || e.abortReason?.includes(reasonIncludes)),
  );
}

function sessionRestarted(s: ExperimentState, sid: string): boolean {
  return Object.values(s.executions).some((e) => e.sessionId === sid && e.restartOf != null);
}

/** 每个模板每一步的完成判定（UI 推导，不影响引擎） */
function guideDone(tplId: string, s: ExperimentState, index: number): boolean {
  switch (tplId) {
    case 'reverse-deadlock': {
      const checks = [
        hasEvent(s, 'jia', 'begin'),
        hasEvent(s, 'jia', undefined, 1, () => true) && s.trajectory.some((e) => e.sessionId === 'jia' && e.key === 1 && (e.kind === 'get-committed' || e.kind === 'get-self')),
        hasEvent(s, 'jia', 'put-private', 1),
        hasEvent(s, 'yi', 'begin'),
        s.trajectory.some((e) => e.sessionId === 'yi' && e.key === 2 && (e.kind === 'get-committed' || e.kind === 'get-missing')),
        hasEvent(s, 'yi', 'put-private', 2),
        hasEvent(s, 'jia', 'wait-enqueue', 2),
        s.trajectory.some((e) => e.kind === 'cycle-detected') && sessionAborted(s, 'yi', 'deadlock-victim'),
        s.trajectory.some((e) => e.sessionId === 'jia' && e.key === 2 && e.kind === 'get-committed'),
        hasEvent(s, 'jia', 'put-private', 2),
        s.commits.some((c) => c.sessionId === 'jia'),
        sessionRestarted(s, 'yi'),
        s.commits.some((c) => c.sessionId === 'yi') && Number(s.values['1']) === 30 && Number(s.values['2']) === 30,
      ];
      return !!checks[index];
    }
    case 'reverse-waitdie': {
      const checks = [
        hasEvent(s, 'jia', 'put-private', 1),
        hasEvent(s, 'yi', 'put-private', 2),
        hasEvent(s, 'jia', 'waitdie-decision', undefined, (d) => (d as { ageCheck?: { allowedToWait?: boolean } })?.ageCheck?.allowedToWait === true),
        sessionAborted(s, 'yi', 'wait-die'),
        s.commits.some((c) => c.sessionId === 'jia'),
        sessionRestarted(s, 'yi'),
        s.commits.some((c) => c.sessionId === 'yi') && Number(s.values['1']) === 30,
      ];
      return !!checks[index];
    }
    case 'acyclic-wait-manual-abort': {
      const checks = [
        hasEvent(s, 'old', 'put-private', 1),
        hasEvent(s, 'new', 'put-private', 2),
        hasEvent(s, 'new', 'wait-enqueue', 1),
        s.commits.some((c) => c.sessionId === 'old'),
        s.trajectory.some((e) => e.sessionId === 'new' && e.key === 1 && e.kind === 'get-committed'),
        s.commits.some((c) => c.sessionId === 'new') && Number(s.values['1']) === 107,
        sessionAborted(s, 'new', 'manual-user-abort'),
        sessionRestarted(s, 'new') && Number(s.values['2']) === 7,
      ];
      return !!checks[index];
    }
    case 'feature-lab': {
      const checks = [
        s.commits.some((c) => c.sessionId === 'reader'),
        s.trajectory.some((e) => e.kind === 'cycle-detected' || e.kind === 'wait-enqueue'),
        hasEvent(s, 'missing', 'expr-rejected'),
      ];
      return !!checks[index];
    }
    default:
      return false;
  }
}

export function GuideBar({
  controller,
  onSelectSession,
}: {
  controller: LabController;
  onSelectSession: (id: string) => void;
}) {
  const state = useLabState(controller);
  const tpl = state.templateId ? getScenario(state.templateId) : undefined;
  const rec = useMemo(() => controller.recommend(), [controller, state]); // state 变化时重算

  const firstUndone = tpl ? tpl.guide.findIndex((_, i) => !guideDone(tpl.id, state, i)) : -1;

  return (
    <div className="guide-bar card">
      <div className="recommend-strip">
        <span className="recommend-label">🧭 下一步建议（仍需你手动点单步）：</span>
        <span className="recommend-reason">{rec.reason}</span>
        {rec.sessionId && rec.kind !== 'none' && (
          <button
            className="btn btn-primary btn-small"
            onClick={() => {
              onSelectSession(rec.sessionId);
              controller.step(rec.sessionId);
            }}
            title="选中推荐会话并执行一条指令"
          >
            {rec.label} ▶
          </button>
        )}
      </div>

      {tpl && (
        <details open={firstUndone >= 0 && firstUndone < 4}>
          <summary className="guide-summary">
            教学时序引导：{tpl.name}
            <span className="guide-progress">
              {tpl.guide.filter((_, i) => guideDone(tpl.id, state, i)).length}/{tpl.guide.length} 步已观察到
            </span>
          </summary>
          <p className="guide-tagline">{tpl.tagline}</p>
          <ol className="guide-steps">
            {tpl.guide.map((g, i) => {
              const done = guideDone(tpl.id, state, i);
              const current = i === firstUndone;
              const seed = tpl.sessions.find((x) => x.name === g.session);
              return (
                <li key={i} className={`guide-step ${done ? 'done' : ''} ${current ? 'current' : ''}`}>
                  <span className="guide-check">{done ? '✓' : current ? '●' : i + 1}</span>
                  <div className="guide-body">
                    <div className="guide-title">{g.title}</div>
                    <div className="guide-expect">预期：{g.expect}</div>
                  </div>
                  {seed && g.action !== 'restart' && g.action !== 'abort' && (
                    <button className="btn btn-ghost btn-tiny" onClick={() => onSelectSession(seed.id)}>
                      定位会话
                    </button>
                  )}
                  {seed && g.action === 'restart' && (
                    <button
                      className="btn btn-warn btn-tiny"
                      onClick={() => {
                        onSelectSession(seed.id);
                        controller.restart(seed.id);
                      }}
                    >
                      重启
                    </button>
                  )}
                  {seed && g.action === 'abort' && (
                    <button
                      className="btn btn-danger btn-tiny"
                      onClick={() => {
                        onSelectSession(seed.id);
                        controller.abort(seed.id);
                      }}
                    >
                      中止
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
          <ul className="guide-points">
            {tpl.points.map((p, i) => (
              <li key={i}>📌 {p}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
