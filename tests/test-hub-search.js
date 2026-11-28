// Note Hub 搜索匹配、摘要截断、高亮与颜色过滤真模块测试：直测 src/hubUtils.js。
// 运行: node tests/test-hub-search.js
const assert = require('node:assert');
const {
  buildMatchSnippet,
  splitHighlightParts,
  filterAndRankNotes
} = require('../src/hubUtils');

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

const sampleSummaries = [
  {
    id: 'note-1',
    color: 'yellow',
    skin: 'street',
    isPinned: true,
    isShaded: false,
    isOpen: true,
    pageCount: 2,
    updatedAt: 1000,
    doneTasks: 1,
    totalTasks: 2,
    pages: [
      { title: '工作周报', contentSnippet: '本周完成了架构重构与单元测试。' },
      { title: '下周计划', contentSnippet: '准备联调 AlphaGenome 接口与性能压测。' }
    ]
  },
  {
    id: 'note-2',
    color: 'blue',
    skin: 'luggage',
    isPinned: false,
    isShaded: false,
    isOpen: false,
    pageCount: 1,
    updatedAt: 900,
    doneTasks: 0,
    totalTasks: 0,
    pages: [
      { title: '购物清单', contentSnippet: '牛奶、咖啡豆、全麦面包' }
    ]
  },
  {
    id: 'note-3',
    color: 'blue',
    isPinned: false,
    isShaded: true,
    isOpen: true,
    pageCount: 1,
    updatedAt: 800,
    doneTasks: 0,
    totalTasks: 0,
    pages: [
      { title: 'Tauri Notes', contentSnippet: 'Check global shortcut Ctrl+Alt+K' }
    ]
  }
];

check('标题命中返回对应便签且 matchedPageIndex 为 0', () => {
  const res = filterAndRankNotes(sampleSummaries, { query: '购物清单' });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].id, 'note-2');
  assert.strictEqual(res[0].matchedPageIndex, 0);
  assert.strictEqual(res[0].isOpen, false);
});

check('跨页正文命中返回命中的 pageIndex（第 2 页 -> 1）并展示第 2 页摘要', () => {
  const res = filterAndRankNotes(sampleSummaries, { query: 'alphagenome' });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].id, 'note-1');
  assert.strictEqual(res[0].matchedPageIndex, 1);
  assert.strictEqual(res[0].matchedPageTitle, '下周计划');
  assert.ok(res[0].snippet.includes('AlphaGenome'));
});

check('大小写不敏感匹配', () => {
  const res = filterAndRankNotes(sampleSummaries, { query: 'CTRL+ALT+K' });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].id, 'note-3');
});

check('颜色过滤与关键词可叠加过滤', () => {
  const onlyBlue = filterAndRankNotes(sampleSummaries, { color: 'blue' });
  assert.deepStrictEqual(onlyBlue.map((x) => x.id), ['note-2', 'note-3']);

  const blueWithQuery = filterAndRankNotes(sampleSummaries, { query: '牛奶', color: 'blue' });
  assert.deepStrictEqual(blueWithQuery.map((x) => x.id), ['note-2']);

  const yellowWithMilk = filterAndRankNotes(sampleSummaries, { query: '牛奶', color: 'yellow' });
  assert.deepStrictEqual(yellowWithMilk, []);
});

check('状态筛选（pinned / hidden / tasks）单独与组合过滤准确', () => {
  assert.deepStrictEqual(
    filterAndRankNotes(sampleSummaries, { status: 'pinned' }).map((x) => x.id),
    ['note-1']
  );
  assert.deepStrictEqual(
    filterAndRankNotes(sampleSummaries, { status: 'hidden' }).map((x) => x.id),
    ['note-2']
  );
  assert.deepStrictEqual(
    filterAndRankNotes(sampleSummaries, { status: 'tasks' }).map((x) => x.id),
    ['note-1']
  );
  assert.deepStrictEqual(
    filterAndRankNotes(sampleSummaries, { status: 'hidden', color: 'blue', query: '咖啡' }).map((x) => x.id),
    ['note-2']
  );
  assert.deepStrictEqual(
    filterAndRankNotes(sampleSummaries, { status: 'pinned', color: 'blue' }),
    []
  );
  assert.strictEqual(
    filterAndRankNotes(sampleSummaries, { status: 'all' }).length,
    3
  );
});

check('无匹配结果返回空数组', () => {
  assert.deepStrictEqual(filterAndRankNotes(sampleSummaries, { query: '不存在的关键词xyz' }), []);
});

check('buildMatchSnippet 在长文本中围绕命中词截断并保留省略号', () => {
  const longText = `${'前缀填充文本 '.repeat(12)}关键命中词在这里${' 后缀填充文本'.repeat(12)}`;
  const snippet = buildMatchSnippet(longText, '关键命中词', 40);
  assert.ok(snippet.includes('关键命中词'));
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(snippet.length <= 42);
});

check('splitHighlightParts 对大小写与正则元字符安全拆分高亮片段', () => {
  const parts = splitHighlightParts('Use Ctrl+Alt+K or ctrl+alt+k now', 'CTRL+ALT+K');
  assert.deepStrictEqual(parts, [
    { text: 'Use ', matched: false },
    { text: 'Ctrl+Alt+K', matched: true },
    { text: ' or ', matched: false },
    { text: 'ctrl+alt+k', matched: true },
    { text: ' now', matched: false }
  ]);
});

check('skin 字段透传与 options.skin 过滤准确（缺省回退 receipt）', () => {
  const all = filterAndRankNotes(sampleSummaries, {});
  assert.strictEqual(all.find((x) => x.id === 'note-1').skin, 'street');
  assert.strictEqual(all.find((x) => x.id === 'note-2').skin, 'luggage');
  assert.strictEqual(all.find((x) => x.id === 'note-3').skin, 'receipt');

  const onlyStreet = filterAndRankNotes(sampleSummaries, { skin: 'street' });
  assert.deepStrictEqual(onlyStreet.map((x) => x.id), ['note-1']);

  const onlyReceipt = filterAndRankNotes(sampleSummaries, { skin: 'receipt', query: 'Tauri' });
  assert.deepStrictEqual(onlyReceipt.map((x) => x.id), ['note-3']);
  assert.strictEqual(onlyReceipt[0].skin, 'receipt');

  const allSkins = filterAndRankNotes(sampleSummaries, { skin: 'all' });
  assert.strictEqual(allSkins.length, 3);
});

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
