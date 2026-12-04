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
    case 'range-predicate-lock': {
      const scansOf = (sid: string) => s.scanResults.filter((x) => x.sessionId === sid);
      const bucketScan = (sid: string) => scansOf(sid).some((sc) => sc.granularity === 'bucket');
      const rangeEdges = (e: (typeof s.trajectory)[number]) =>
        ((e.data as { edges?: { scope?: string }[] } | undefined)?.edges ?? []);
      const checks: boolean[] = [
        // 0-10 核心时序（精确）
        hasEvent(s, 't1', 'begin'),
        scansOf('t1')[0]?.l === 10 && scansOf('t1')[0]?.r === 20 && scansOf('t1')[0]?.empty === true,
        hasEvent(s, 't2', 'begin'),
        s.trajectory.some((e) => e.sessionId === 't2' && e.kind === 'wait-enqueue' && e.data && (e.data as { range?: boolean }).range),
        hasEvent(s, 't3', 'begin'),
        hasEvent(s, 't3', 'insert-private', 25) && !s.trajectory.some((e) => e.sessionId === 't3' && e.kind === 'wait-enqueue'),
        s.commits.some((c) => c.sessionId === 't3' && c.writes.some((w) => w.key === 25 && w.to === 250)),
        scansOf('t1').length >= 2 && scansOf('t1').every((sc) => sc.entries.length === 0),
        s.commits.some((c) => c.sessionId === 't1'),
        hasEvent(s, 't2', 'insert-private', 15),
        s.commits.some((c) => c.sessionId === 't2' && c.writes.some((w) => w.key === 15 && w.to === 150)),
        // 11-14 端点 r
        scansOf('er-scan').length >= 1,
        hasEvent(s, 'er-ins', 'insert-private', 200) &&
          !s.trajectory.some((e) => e.sessionId === 'er-ins' && e.kind === 'wait-enqueue'),
        scansOf('er-scan')[1]?.entries.length === 0 && !(scansOf('er-scan')[1]?.keys ?? []).includes(200),
        s.commits.some((c) => c.sessionId === 'er-scan'),
        // 15-19 端点 l
        scansOf('el-scan').length >= 1,
        s.trajectory.some((e) => e.sessionId === 'el-ins' && e.kind === 'wait-enqueue'),
        scansOf('el-scan')[1]?.entries.length === 0,
        s.commits.some((c) => c.sessionId === 'el-scan'),
        s.commits.some((c) => c.sessionId === 'el-ins' && c.writes.some((w) => w.key === 300)),
        // 20-23 范围升级①（同事务重入）
        scansOf('up1').length >= 1,
        hasEvent(s, 'up1', 'insert-private', 550) &&
          s.trajectory.some((e) => e.sessionId === 'up1' && e.kind === 'lock-upgrade-granted'),
        scansOf('up1')[1]?.entries.some((e) => e.key === 550 && e.value === 5500) === true,
        s.commits.some((c) => c.sessionId === 'up1' && c.writes.some((w) => w.key === 550)),
        // 24-31 范围升级②（竞争成环 + 失败改脚本）
        scansOf('up2a').length >= 1,
        scansOf('up2b').length >= 1,
        s.trajectory.some((e) => e.sessionId === 'up2a' && e.kind === 'wait-enqueue'),
        s.trajectory.some((e) => e.kind === 'cycle-detected') && sessionAborted(s, 'up2b', 'deadlock-victim'),
        s.commits.some((c) => c.sessionId === 'up2a' && c.writes.some((w) => w.key === 750 && w.to === 1)),
        sessionRestarted(s, 'up2b'),
        s.trajectory.some((e) => e.sessionId === 'up2b' && e.kind === 'instr-rejected' && e.key === 750),
        s.commits.some((c) => c.sessionId === 'up2b' && c.writes.some((w) => w.key === 750 && w.to === 2)),
        // 32-38 粗桶对照（通常在重新载入的新实验中进行）
        s.rangeLocks.granularity === 'bucket',
        bucketScan('t1') &&
          scansOf('t1').some(
            (sc) => sc.granularity === 'bucket' && sc.actualIntervals.length === 1 && sc.actualIntervals[0].lo === 0 && sc.actualIntervals[0].hi === 100,
          ),
        s.trajectory.some(
          (e) => e.sessionId === 't2' && e.kind === 'wait-enqueue' && rangeEdges(e).some((ed) => ed.scope === 'real'),
        ),
        s.trajectory.some(
          (e) => e.sessionId === 't3' && e.kind === 'wait-enqueue' && rangeEdges(e).some((ed) => ed.scope === 'extra'),
        ),
        s.commits.some((c) => c.sessionId === 't1') && scansOf('t1').filter((sc) => sc.granularity === 'bucket').length >= 2,
        s.commits.some((c) => c.sessionId === 't2' && c.writes.some((w) => w.key === 15)),
        s.commits.some((c) => c.sessionId === 't3' && c.writes.some((w) => w.key === 25)),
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
                  {g.action === 'range-mode' && (
                    <button
                      className={`btn btn-small ${state.rangeLocks.granularity === g.rangeMode ? 'btn-primary' : 'btn-ghost'}`}
                      onClick={() => controller.setRangeMode(g.rangeMode ?? 'bucket', g.rangeBucketWidth ?? 100)}
                      title="切换范围保护实现粒度（仅影响之后的新申请）"
                    >
                      {g.rangeMode === 'bucket' ? `切到宽 ${g.rangeBucketWidth ?? 100} 桶` : '切到精确区间'}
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
