// UI 静态渲染冒烟测试：在 Node 中用 renderToStaticMarkup 渲染全部面板，
// 状态驱动到“反向死锁裁决后”的丰富中点（含环快照幽灵节点、中止卡片、轨迹）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import App from '../App';
import { LabController } from './controller';
import { MemoryKV } from '../persistence/kv';
import { createStateFromScenario, getScenario } from '../engine/scenarios';
import { WaitGraph, LockBoard } from './WaitGraph';
import { SessionPanel } from './SessionPanel';
import { TablePanel, TracePanel, LabPanel } from './Panels';
import { GuideBar } from './GuideBar';

function deadlockMidController(): LabController {
  const s0 = createStateFromScenario(getScenario('reverse-deadlock')!, 'exp-smoke');
  const c = new LabController(new MemoryKV(), s0);
  c.step('jia');
  c.step('jia');
  c.step('jia'); // BEGIN / GET A / PUT A
  c.step('yi');
  c.step('yi');
  c.step('yi'); // BEGIN / GET B / PUT B
  c.step('jia'); // 甲等待乙
  c.step('yi'); // 乙成环被裁决中止，甲唤醒
  return c;
}

describe('UI 面板静态渲染冒烟', () => {
  it('死锁中点状态下所有面板可渲染且包含关键内容', () => {
    const c = deadlockMidController();
    const s = c.state;
    expect(s.lastAdjudication?.victimExecIds).toContain(2);

    const graph = renderToStaticMarkup(<WaitGraph state={s} />);
    expect(graph).toContain('事务等待关系图');
    expect(graph).toContain('cycle-edge-path'); // 最近环红色叠加
    expect(graph).toContain('受害者');

    const locks = renderToStaticMarkup(<LockBoard state={s} />);
    expect(locks).toContain('持有者');
    expect(locks).toContain('等待队列');

    const session = renderToStaticMarkup(<SessionPanel controller={c} sessionId="jia" />);
    expect(session).toContain('单步执行一条指令');
    expect(session).toContain('执行进度');
    expect(session).toContain('私有写集');

    const table = renderToStaticMarkup(<TablePanel state={s} />);
    expect(table).toContain('已提交数据表');
    expect(table).toContain('提交溯源');

    const trace = renderToStaticMarkup(<TracePanel state={s} />);
    expect(trace).toContain('检环');
    expect(trace).toContain('受害者中止');

    const lab = renderToStaticMarkup(<LabPanel controller={c} />);
    expect(lab).toContain('导出实验包');
    expect(lab).toContain('Wait-Die');
    expect(lab).toContain('IndexedDB 四切片保存情况');

    const guide = renderToStaticMarkup(<GuideBar controller={c} onSelectSession={() => undefined} />);
    expect(guide).toContain('教学时序引导');
    expect(guide).toContain('下一步建议');
  });

  it('特性实验台初始状态与缺失值会话可渲染', () => {
    const c = new LabController(new MemoryKV(), createStateFromScenario(getScenario('feature-lab')!, 'exp-feat'));
    expect(renderToStaticMarkup(<WaitGraph state={c.state} />)).toContain('事务等待关系图');
    expect(renderToStaticMarkup(<SessionPanel controller={c} sessionId="missing" />)).toContain('脚本编辑器');
    expect(renderToStaticMarkup(<LabPanel controller={c} />)).toContain('并发裁决机制');
  });

  it('App 整树在未登录时渲染演示登录页（含测试账号）', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('事务并发实验台');
    expect(html).toContain('进入实验台');
    expect(html).toContain('student123');
    expect(html).toContain('review123');
  });
});
