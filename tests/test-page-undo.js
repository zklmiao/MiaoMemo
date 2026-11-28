// 页删除撤销与卷起标题回退真模块测试：直测 noteUtils.js。
// 运行: node tests/test-page-undo.js
const assert = require('node:assert');
const {
  countTaskProgress,
  resolvePageTitle,
  formatShadeTitle,
  deletePageAt,
  restoreDeletedPage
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

check('countTaskProgress 统计已完成与总待办数', () => {
  assert.deepStrictEqual(countTaskProgress(''), { done: 0, total: 0 });
  assert.deepStrictEqual(countTaskProgress('- [ ] A\n- [x] B\n  - [X] C\n普通文本'), {
    done: 2,
    total: 3
  });
});

check('resolvePageTitle 优先显式标题，其次正文首行，最后回退文案', () => {
  assert.strictEqual(resolvePageTitle({ title: '  周报  ', content: '# 正文' }), '周报');
  assert.strictEqual(resolvePageTitle({ title: '  ', content: '- [ ] 买牛奶\n细节' }), '买牛奶');
  assert.strictEqual(resolvePageTitle({ title: '', content: '---\n' }), '无标题');
  assert.strictEqual(resolvePageTitle({ title: '', content: '' }, '无标题便签'), '无标题便签');
});

check('formatShadeTitle 组合卷起标题与待办进度', () => {
  assert.deepStrictEqual(
    formatShadeTitle({ title: '', content: '# 今日待办\n- [x] 1\n- [ ] 2' }),
    { title: '今日待办', done: 1, total: 2, label: '今日待办 (1/2)' }
  );
  assert.deepStrictEqual(
    formatShadeTitle({ title: '', content: '' }),
    { title: '无标题便签', done: 0, total: 0, label: '无标题便签' }
  );
});

check('deletePageAt 仅剩 1 页时拒绝删除', () => {
  assert.strictEqual(deletePageAt([{ title: 'A', content: '1' }], 0), null);
  assert.strictEqual(deletePageAt([], 0), null);
});

check('deletePageAt 删除中间页与末页并正确计算目标索引', () => {
  const initial = [
    { title: 'P1', content: 'c1' },
    { title: 'P2', content: 'c2' },
    { title: 'P3', content: 'c3' }
  ];
  const mid = deletePageAt(initial, 1);
  assert.deepStrictEqual(mid.pages, [
    { title: 'P1', content: 'c1' },
    { title: 'P3', content: 'c3' }
  ]);
  assert.strictEqual(mid.currentPageIndex, 1);
  assert.deepStrictEqual(mid.deleted, { page: { title: 'P2', content: 'c2' }, index: 1 });
  // 不修改原数组
  assert.strictEqual(initial.length, 3);

  const last = deletePageAt(initial, 2);
  assert.strictEqual(last.currentPageIndex, 1);
});

check('restoreDeletedPage 将删除页精确插回原索引并恢复焦点页', () => {
  const initial = [
    { title: 'P1', content: 'c1' },
    { title: 'P2', content: 'c2' },
    { title: 'P3', content: 'c3' }
  ];
  const afterDelete = deletePageAt(initial, 1);
  const restored = restoreDeletedPage(afterDelete.pages, afterDelete.deleted);
  assert.deepStrictEqual(restored.pages, initial);
  assert.strictEqual(restored.currentPageIndex, 1);

  // 索引越界时钳位到末尾
  const clamped = restoreDeletedPage([{ title: 'Only', content: 'x' }], {
    page: { title: 'Tail', content: 'y' },
    index: 9
  });
  assert.strictEqual(clamped.currentPageIndex, 1);
  assert.strictEqual(clamped.pages[1].title, 'Tail');
});

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
