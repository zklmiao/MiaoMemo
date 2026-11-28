// 页面拖拽/键盘排序纯函数真模块测试：直测 noteUtils.js。
// 运行: node tests/test-page-reorder.js
const assert = require('node:assert');
const { reorderPages } = require('../src/noteUtils');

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

const samplePages = () => [
  { title: 'P1', content: 'c1' },
  { title: 'P2', content: 'c2' },
  { title: 'P3', content: 'c3' },
  { title: 'P4', content: 'c4' }
];

check('向前拖拽：第 3 页拖到第 1 位，当前页为第 1 页时随之后移', () => {
  const initial = samplePages();
  const res = reorderPages(initial, 0, 2, 0);
  assert.deepStrictEqual(
    res.pages.map((p) => p.title),
    ['P3', 'P1', 'P2', 'P4']
  );
  assert.strictEqual(res.currentPageIndex, 1);
  // 原数组不被修改
  assert.deepStrictEqual(
    initial.map((p) => p.title),
    ['P1', 'P2', 'P3', 'P4']
  );
});

check('向后拖拽：第 1 页拖到第 3 位，当前页在区间内随之前移', () => {
  const res = reorderPages(samplePages(), 2, 0, 2);
  assert.deepStrictEqual(
    res.pages.map((p) => p.title),
    ['P2', 'P3', 'P1', 'P4']
  );
  assert.strictEqual(res.currentPageIndex, 1);
});

check('拖动当前页本身：currentPageIndex 精准跟随到目标位', () => {
  const forward = reorderPages(samplePages(), 1, 1, 3);
  assert.deepStrictEqual(
    forward.pages.map((p) => p.title),
    ['P1', 'P3', 'P4', 'P2']
  );
  assert.strictEqual(forward.currentPageIndex, 3);

  const backward = reorderPages(samplePages(), 3, 3, 0);
  assert.deepStrictEqual(
    backward.pages.map((p) => p.title),
    ['P4', 'P1', 'P2', 'P3']
  );
  assert.strictEqual(backward.currentPageIndex, 0);
});

check('拖动非当前页跨过当前页：双向均保持所看页面不变', () => {
  // 当前看 P2 (index 1)，把 P1 (0) 拖到 index 2 -> P2 变为 index 0
  const crossForward = reorderPages(samplePages(), 1, 0, 2);
  assert.strictEqual(crossForward.pages[crossForward.currentPageIndex].title, 'P2');
  assert.strictEqual(crossForward.currentPageIndex, 0);

  // 当前看 P2 (index 1)，把 P4 (3) 拖到 index 0 -> P2 变为 index 2
  const crossBackward = reorderPages(samplePages(), 1, 3, 0);
  assert.strictEqual(crossBackward.pages[crossBackward.currentPageIndex].title, 'P2');
  assert.strictEqual(crossBackward.currentPageIndex, 2);

  // 未跨过当前页（当前看 P4 index 3，把 P1 拖到 index 1）-> currentPageIndex 不变
  const untouched = reorderPages(samplePages(), 3, 0, 1);
  assert.strictEqual(untouched.currentPageIndex, 3);
  assert.strictEqual(untouched.pages[untouched.currentPageIndex].title, 'P4');
});

check('越界与同位输入原样返回且不丢页', () => {
  const initial = samplePages();
  assert.deepStrictEqual(reorderPages(initial, 1, 1, 1), {
    pages: initial,
    currentPageIndex: 1
  });
  assert.deepStrictEqual(reorderPages(initial, 1, -1, 2), {
    pages: initial,
    currentPageIndex: 1
  });
  assert.deepStrictEqual(reorderPages(initial, 1, 0, 4), {
    pages: initial,
    currentPageIndex: 1
  });
  assert.deepStrictEqual(reorderPages(initial, 1, 1.5, 2), {
    pages: initial,
    currentPageIndex: 1
  });
  assert.deepStrictEqual(reorderPages([], 0, 0, 0), {
    pages: [],
    currentPageIndex: 0
  });
});

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
