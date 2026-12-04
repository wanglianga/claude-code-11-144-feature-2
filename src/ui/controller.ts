// React 与引擎/持久化之间的控制器：持有当前实验状态，所有用户操作走 applyAction，
// 状态变化后通知 React（useSyncExternalStore）并防抖写入 IndexedDB 四切片。

import { applyAction } from '../engine/engine';
import { createStateFromScenario, getScenario, SCENARIOS } from '../engine/scenarios';
import { buildExport, buildStateJson, parseExportJson, replayWithReport } from '../engine/replay';
import type { ReplayReport, ExperimentState, UserAction } from '../engine/types';
import { IdbKV, listExperiments, loadExperimentSlices, saveExperimentSlices, sliceStats, deleteExperimentSlices } from '../persistence/idb';
import type { ExperimentMeta } from '../persistence/idb';
import { MemoryKV, type KV } from '../persistence/kv';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface Recommendation {
  sessionId: string;
  sessionName: string;
  kind: 'resume-blocked' | 'step-holder' | 'restart' | 'step' | 'none';
  label: string;
  reason: string;
}

export class LabController {
  kv: KV;
  state: ExperimentState;
  metas: ExperimentMeta[] = [];
  saveStatus: SaveStatus = 'idle';
  saveError?: string;
  lastSavedAt?: number;
  stats: Record<string, { records: number; bytes: number }> | null = null;
  replayReport: ReplayReport | null = null;
  bootstrapped = false;

  private listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(kv?: KV, initial?: ExperimentState) {
    this.kv = kv ?? (typeof indexedDB !== 'undefined' ? new IdbKV() : new MemoryKV());
    this.state = initial ?? createStateFromScenario(SCENARIOS[0], 'exp-default');
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): ExperimentState => this.state;

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  dispatch(action: UserAction): void {
    this.state = applyAction(this.state, action);
    this.replayReport = null; // 状态已变，旧重放报告失效
    this.emit();
    this.scheduleSave();
  }

  step(sessionId: string): void {
    this.dispatch({ t: 'step', sessionId });
  }

  abort(sessionId: string): void {
    this.dispatch({ t: 'abort', sessionId });
  }

  restart(sessionId: string): void {
    this.dispatch({ t: 'restart', sessionId });
  }

  setPolicy(policy: ExperimentState['policy']): void {
    this.dispatch({ t: 'set-policy', policy });
  }

  setRangeMode(granularity: ExperimentState['rangeLocks']['granularity'], bucketWidth?: number): void {
    this.dispatch({ t: 'set-range-mode', granularity, bucketWidth });
  }

  editScript(sessionId: string, text: string): void {
    this.dispatch({ t: 'edit-script', sessionId, text });
  }

  renameSession(sessionId: string, name: string): void {
    this.dispatch({ t: 'rename-session', sessionId, name });
  }

  createSession(name: string, text?: string): string {
    const id = `s-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
    const defaultText =
      text ??
      `BEGIN\nGET 1 -> x\nPUT 1 = x + 1\nCOMMIT\n`;
    this.dispatch({ t: 'create-session', id, name, text: defaultText });
    return id;
  }

  /** 运行到底：对同一会话反复单步，直到阻塞/终态或达到上限（每一步仍是一条指令） */
  runToBlock(sessionId: string, maxSteps = 80): void {
    for (let i = 0; i < maxSteps; i++) {
      const session = this.state.sessions.find((x) => x.id === sessionId);
      if (!session || session.currentExecId == null) {
        this.step(sessionId);
        continue;
      }
      const exec = this.state.executions[session.currentExecId];
      if (!exec || exec.status === 'waiting' || exec.status === 'committed' || exec.status === 'aborted') break;
      this.step(sessionId);
      const out = this.state.lastOutcome;
      if (out && (!out.ok || out.kind === 'blocked' || out.kind === 'committed' || out.kind === 'aborted')) break;
    }
  }

  private scheduleSave(): void {
    this.saveStatus = 'saving';
    this.emit();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.persist();
    }, 200);
  }

  async persist(): Promise<void> {
    try {
      const now = Date.now();
      await saveExperimentSlices(this.kv, this.state, now);
      this.saveStatus = 'saved';
      this.lastSavedAt = now;
      this.saveError = undefined;
      this.metas = await listExperiments(this.kv);
      this.stats = await sliceStats(this.kv, this.state.id);
    } catch (e) {
      this.saveStatus = 'error';
      this.saveError = e instanceof Error ? e.message : String(e);
    }
    this.emit();
  }

  async bootstrap(): Promise<void> {
    try {
      this.metas = await listExperiments(this.kv);
      if (this.metas.length > 0) {
        const loaded = await loadExperimentSlices(this.kv, this.metas[0].id);
        if (loaded) this.state = loaded;
      } else {
        this.state = createStateFromScenario(SCENARIOS[0], `exp-${Date.now().toString(36)}`);
        await this.persist();
      }
      this.stats = await sliceStats(this.kv, this.state.id);
    } catch (e) {
      this.saveStatus = 'error';
      this.saveError = e instanceof Error ? e.message : String(e);
    } finally {
      this.bootstrapped = true;
      this.emit();
    }
  }

  async openExperiment(id: string): Promise<void> {
    const loaded = await loadExperimentSlices(this.kv, id);
    if (loaded) {
      this.state = loaded;
      this.replayReport = null;
      this.emit();
      await this.refreshStats();
    }
  }

  async newFromScenario(templateId: string): Promise<string> {
    const tpl = getScenario(templateId);
    if (!tpl) return this.state.id;
    const id = `exp-${Date.now().toString(36)}`;
    this.state = createStateFromScenario(tpl, id);
    this.replayReport = null;
    this.emit();
    await this.persist();
    return id;
  }

  async newBlankExperiment(name: string): Promise<string> {
    const id = `exp-${Date.now().toString(36)}`;
    this.state = createStateFromScenario(
      {
        id: 'blank',
        name,
        tagline: '',
        policy: 'deadlock',
        initialTable: { '1': 0, '2': 0 },
        keyLabels: { '1': 'A', '2': 'B' },
        sessions: [],
        guide: [],
        points: [],
      },
      id,
    );
    this.replayReport = null;
    this.emit();
    await this.persist();
    return id;
  }

  async removeExperiment(id: string): Promise<void> {
    await deleteExperimentSlices(this.kv, id);
    this.metas = await listExperiments(this.kv);
    if (this.state.id === id) {
      this.state = createStateFromScenario(SCENARIOS[0], `exp-${Date.now().toString(36)}`);
      await this.persist();
    }
    this.emit();
  }

  async refreshStats(): Promise<void> {
    this.stats = await sliceStats(this.kv, this.state.id);
    this.emit();
  }

  exportBundleText(): string {
    return JSON.stringify(buildExport(this.state, new Date().toISOString()), null, 2);
  }

  exportStateJsonText(): string {
    return buildStateJson(this.state);
  }

  async importBundleText(text: string): Promise<ReplayReport> {
    const bundle = parseExportJson(text);
    const { state, report } = replayWithReport(bundle);
    this.state = state;
    this.replayReport = report;
    this.emit();
    await this.persist();
    return report;
  }

  async runReplayCheck(): Promise<ReplayReport> {
    const bundle = buildExport(this.state, new Date().toISOString());
    const { report } = replayWithReport(bundle);
    this.replayReport = report;
    this.emit();
    return report;
  }

  /** 根据当前状态给出下一步手工单步建议（不自动执行） */
  recommend(): Recommendation {
    const s = this.state;
    const nameOf = (sid: string) => s.sessions.find((x) => x.id === sid)?.name ?? sid;
    const execOfSession = (sid: string) => {
      const sess = s.sessions.find((x) => x.id === sid);
      return sess?.currentExecId != null ? s.executions[sess.currentExecId] : undefined;
    };

    // 1) 阻塞指令的锁已被唤醒授予（pump 已加锁/保护，但指令数据动作尚未执行）→ 继续单步该会话
    for (const sess of s.sessions) {
      const e = execOfSession(sess.id);
      if (!e || e.status !== 'running') continue;
      if (e.blockedPc !== e.pc) continue;
      const ins = e.script[e.pc];
      if ((ins?.kind === 'GET' || ins?.kind === 'PUT') && ins.key != null) {
        const held = s.locks[String(ins.key)]?.holders.some((h) => h.execId === e.execId);
        if (held) {
          return {
            sessionId: sess.id,
            sessionName: sess.name,
            kind: 'resume-blocked',
            label: `继续单步「${sess.name}」`,
            reason: `其第 ${ins.index + 1} 条指令（${ins.kind} 键 ${ins.key}）的锁已获授予，再点一次单步即可完成该指令（阻塞未越过它）`,
          };
        }
      }
      if (ins?.kind === 'SCAN' || ins?.kind === 'INSERT' || ins?.kind === 'DELETE') {
        const heldRange = s.rangeLocks.protections.some(
          (p) => p.execId === e.execId && p.target.instrIndex === e.pc,
        );
        if (heldRange) {
          const desc =
            ins.kind === 'SCAN' ? `SCAN [${ins.l},${ins.r})` : `${ins.kind} 键 ${ins.key}`;
          return {
            sessionId: sess.id,
            sessionName: sess.name,
            kind: 'resume-blocked',
            label: `继续单步「${sess.name}」`,
            reason: `其第 ${ins.index + 1} 条指令（${desc}）的范围保护已完整授予，再点一次单步即可计算扫描结果/完成写指令（阻塞未越过它）`,
          };
        }
      }
    }

    // 2) 有会话正在等待 → 建议推进阻挡者（持锁/持范围保护者）会话
    for (const sess of s.sessions) {
      const e = execOfSession(sess.id);
      if (!e || e.status !== 'waiting' || e.waitRequestId == null) continue;
      const recordReq = Object.values(s.locks)
        .flatMap((l) => l.queue)
        .find((q) => q.id === e.waitRequestId);
      const rangeReq = s.rangeLocks.queue.find((q) => q.id === e.waitRequestId);
      const req = recordReq ?? rangeReq;
      const holderEdge = req?.edges.find((x) => x.reason === 'holder-conflict');
      const targetId = holderEdge?.toExecId ?? req?.edges[0]?.toExecId;
      const targetExec = targetId != null ? s.executions[targetId] : undefined;
      if (targetExec) {
        const targetSess = s.sessions.find((x) => x.id === targetExec.sessionId);
        if (targetSess) {
          const scopeNote = holderEdge?.scope === 'extra' ? '（粗桶额外阻挡，原谓词并不重叠）' : '';
          return {
            sessionId: targetSess.id,
            sessionName: targetSess.name,
            kind: 'step-holder',
            label: `单步推进阻挡者「${targetSess.name}」`,
            reason: `「${sess.name}」正等待执行 #${targetExec.execId}（${nameOf(targetExec.sessionId)}）的${rangeReq ? '范围' : '记录'}锁/保护${scopeNote}；推进持锁会话的下一条指令（通常是 COMMIT/ABORT）以释放保护`,
          };
        }
      }
    }

    // 3) 当前执行已中止 → 建议重启
    for (const sess of s.sessions) {
      const e = execOfSession(sess.id);
      if (e?.status === 'aborted') {
        return {
          sessionId: sess.id,
          sessionName: sess.name,
          kind: 'restart',
          label: `重新启动「${sess.name}」`,
          reason: `执行 #${e.execId} 已中止（${e.abortReason?.slice(0, 60) ?? ''}…）；重启将分配新执行编号并沿用开始戳 t=${e.startStamp}`,
        };
      }
    }

    // 4) 任意运行中/就绪会话可单步
    for (const sess of s.sessions) {
      const e = execOfSession(sess.id);
      if (e && (e.status === 'running' || e.status === 'ready') && e.pc < e.script.length) {
        return {
          sessionId: sess.id,
          sessionName: sess.name,
          kind: 'step',
          label: `单步「${sess.name}」`,
          reason: `下一条指令：${e.script[e.pc]?.raw ?? ''}`,
        };
      }
    }

    return { sessionId: '', sessionName: '', kind: 'none', label: '所有会话均已结束', reason: '可载入新场景、新建会话或导出实验包' };
  }
}

// React 绑定 hook
import { useSyncExternalStore } from 'react';

export function useLabState(controller: LabController): ExperimentState {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}
