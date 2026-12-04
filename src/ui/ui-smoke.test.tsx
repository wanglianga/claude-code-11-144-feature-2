// UI 静态渲染冒烟测试：在 Node 中用 renderToStaticMarkup 渲染全部面板，
// 状态驱动到“反向死锁裁决后”的丰富中点（含环快照幽灵节点、中止卡片、轨迹）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import App from '../App';
import { LabController } from './controller';
import { MemoryKV } from '../persistence/kv';
import { createStateFromScenario, getScenario } from '../engine/scenarios';
import { WaitGraph, LockBoard } from './WaitGraph';
import { RangePanel } from './RangePanel';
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

    const range = renderToStaticMarkup(<RangePanel state={s} controller={c} onSelectSession={() => undefined} />);
    expect(range).toContain('范围保护实现');
    expect(range).toContain('键域区间轴');
    expect(range).toContain('SCAN 谓词结果');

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

  it('范围谓词场景驱动到 T2 等待中点时 RangePanel/SessionPanel 可渲染且含 real 阻挡', () => {
    const c = new LabController(new MemoryKV(), createStateFromScenario(getScenario('range-predicate-lock')!, 'exp-range-smoke'));
    c.step('t1'); // BEGIN
    c.step('t1'); // SCAN 10 20 -> s1（精确 S 保护，空结果）
    c.step('t2'); // BEGIN
    c.step('t2'); // INSERT 15 → 阻塞
    c.step('t3'); // BEGIN
    c.step('t3'); // INSERT 25 → 精确模式立即授予并完成
    const s = c.state;
    expect(s.rangeLocks.queue).toHaveLength(1);
    expect(s.rangeLocks.queue[0].edges.some((e) => e.scope === 'real')).toBe(true);

    const rangeHtml = renderToStaticMarkup(<RangePanel state={s} controller={c} onSelectSession={() => undefined} />);
    expect(rangeHtml).toContain('范围保护实现');
    expect(rangeHtml).toContain('语义真正冲突');
    expect(rangeHtml).toContain('SCAN #1');
    const sessionHtml = renderToStaticMarkup(<SessionPanel controller={c} sessionId="t1" />);
    expect(sessionHtml).toContain('本事务的 SCAN 谓词结果');
    expect(sessionHtml).toContain('[10, 20)');

    const guideHtml = renderToStaticMarkup(<GuideBar controller={c} onSelectSession={() => undefined} />);
    expect(guideHtml).toContain('范围谓词锁');
    expect(guideHtml).toContain('切到宽 100 桶');
  });

  it('App 整树在未登录时渲染演示登录页（含测试账号）', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('事务并发实验台');
    expect(html).toContain('进入实验台');
    expect(html).toContain('student123');
    expect(html).toContain('review123');
  });
});
