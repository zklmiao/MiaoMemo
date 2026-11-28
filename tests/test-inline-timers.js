// 行内倒计时真实时钟与页面稳定标识测试：直测 noteUtils.js。
// 运行: node tests/test-inline-timers.js
const assert = require('node:assert');
const {
  extractInlineTimerOccurrences,
  tickRunningTimers,
  pauseTimerEntry,
  resumeTimerEntry,
  resetTimerEntry,
  reconcilePageTimerMap,
  reorderPages,
  parseMarkdownInline
} = require('../src/noteUtils');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL: ${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

check('tickRunningTimers 按真实墙钟时间推进并在暂停/恢复/到点时保持准确', () => {
  const timers = new Map();
  const t0 = 1_700_000_000_000;
  reconcilePageTimerMap(timers, 'p1', '专注 @2m', t0);
  const entry = timers.get('p1:2m#0');
  assert.ok(entry);
  assert.strictEqual(entry.state, 'running');
  assert.strictEqual(entry.remainingSec, 120);

  // 模拟切入编辑态或切换分页 37.2 秒后按墙钟对齐
  const r1 = tickRunningTimers(timers, t0 + 37_200);
  assert.strictEqual(r1.changed, true);
  assert.strictEqual(r1.newlyDue.length, 0);
  assert.strictEqual(entry.remainingSec, 83);

  // 暂停 20 秒不应消耗倒计时
  pauseTimerEntry(entry, t0 + 38_000, false);
  assert.strictEqual(entry.state, 'paused');
  assert.strictEqual(entry.remainingSec, 82);
  tickRunningTimers(timers, t0 + 58_000);
  assert.strictEqual(entry.remainingSec, 82);

  // 恢复后再过 82 秒应准确到点
  resumeTimerEntry(entry, t0 + 58_000);
  assert.strictEqual(entry.state, 'running');
  const r2 = tickRunningTimers(timers, t0 + 58_000 + 82_000);
  assert.strictEqual(r2.newlyDue.length, 1);
  assert.strictEqual(entry.state, 'due');
  assert.strictEqual(entry.remainingSec, 0);

  resetTimerEntry(entry, t0 + 150_000);
  assert.strictEqual(entry.state, 'paused');
  assert.strictEqual(entry.remainingSec, 120);
});

check('reconcilePageTimerMap 忽略代码/URL 并在上方插行或勾销任务时保持计时状态', () => {
  const timers = new Map();
  const t0 = 1_700_000_000_000;
  const initialText = [
    '跳过 `@15m` 和 https://example.com/@15m',
    '- [ ] 第一项 @15m',
    '- [ ] 第二项 @15m'
  ].join('\n');

  const occ = extractInlineTimerOccurrences(initialText, new Date(t0));
  assert.strictEqual(occ.length, 2);
  assert.deepStrictEqual(
    occ.map((o) => o.occKey),
    ['15m#0', '15m#1']
  );

  reconcilePageTimerMap(timers, 'p1', initialText, t0);
  tickRunningTimers(timers, t0 + 120_000);
  assert.strictEqual(timers.get('p1:15m#0').remainingSec, 780);
  assert.strictEqual(timers.get('p1:15m#1').remainingSec, 780);

  // 上方插入新行 + 勾选第一项：#0 自动暂停且保留已消耗时间，#1 继续运行不重置
  const editedText = [
    '顶部新增第 1 行',
    '顶部新增第 2 行',
    '跳过 `@15m` 和 https://example.com/@15m',
    '- [x] 第一项 @15m',
    '- [ ] 第二项 @15m'
  ].join('\n');

  reconcilePageTimerMap(timers, 'p1', editedText, t0 + 125_000);
  assert.strictEqual(timers.get('p1:15m#0').state, 'paused');
  assert.strictEqual(timers.get('p1:15m#0').pausedByTaskDone, true);
  assert.strictEqual(timers.get('p1:15m#0').remainingSec, 775);
  assert.strictEqual(timers.get('p1:15m#1').state, 'running');

  // 删除第二个 @15m 后自动清理孤儿条目
  reconcilePageTimerMap(timers, 'p1', '- [x] 第一项 @15m', t0 + 130_000);
  assert.strictEqual(timers.has('p1:15m#0'), true);
  assert.strictEqual(timers.has('p1:15m#1'), false);
});

check('reorderPages 保持页面对象引用以稳定隔离 WeakMap pageUid 与定时器', () => {
  const pageA = { title: 'A', content: '专注 @5m' };
  const pageB = { title: 'B', content: '休息 @10m' };
  const uidMap = new WeakMap([
    [pageA, 'uid-A'],
    [pageB, 'uid-B']
  ]);

  const timers = new Map();
  const t0 = 1_700_000_000_000;
  reconcilePageTimerMap(timers, uidMap.get(pageA), pageA.content, t0);
  reconcilePageTimerMap(timers, uidMap.get(pageB), pageB.content, t0);
  tickRunningTimers(timers, t0 + 60_000);

  const reordered = reorderPages([pageA, pageB], 0, 0, 1);
  assert.ok(reordered);
  assert.strictEqual(reordered.currentPageIndex, 1);
  assert.strictEqual(uidMap.get(reordered.pages[0]), 'uid-B');
  assert.strictEqual(uidMap.get(reordered.pages[1]), 'uid-A');
  // 页面重排后不新增持久字段且计时器各自精确保留剩余时间
  assert.deepStrictEqual(Object.keys(reordered.pages[1]).sort(), ['content', 'title']);
  assert.strictEqual(timers.get('uid-A:5m#0').remainingSec, 240);
  assert.strictEqual(timers.get('uid-B:10m#0').remainingSec, 540);
});

check('parseMarkdownInline 支持自定义 timer key 同时保留默认行号键', () => {
  const defaultHtml = parseMarkdownInline('专注 @15m', { lineIndex: 3 });
  assert.ok(defaultHtml.includes('data-timer-key="3:15m"'));

  const customHtml = parseMarkdownInline('专注 @15m', {
    lineIndex: 3,
    renderTimer: () => ({ key: 'p2:15m#0', state: 'running', label: '15:00' })
  });
  assert.ok(customHtml.includes('data-timer-key="p2:15m#0"'));
});

if (failed > 0) {
  process.exit(1);
}
console.log('ALL PASSED');
