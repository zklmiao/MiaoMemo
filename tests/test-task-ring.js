// 底栏圆环任务进度计算真模块测试：直测 src/noteUtils.js::computeTaskRingMetrics。
// 运行: node tests/test-task-ring.js
const assert = require('node:assert');
const { computeTaskRingMetrics } = require('../src/noteUtils');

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

check('无任务（total === 0）返回 0% 且圆弧全空', () => {
  const res = computeTaskRingMetrics(0, 0);
  assert.strictEqual(res.percent, 0);
  assert.strictEqual(res.allDone, false);
  assert.strictEqual(res.dashOffset, res.circumference);
});

check('部分完成（2/4）返回 50% 与半周长 dashOffset', () => {
  const res = computeTaskRingMetrics(2, 4, 5.5);
  const expectedCirc = 2 * Math.PI * 5.5;
  assert.strictEqual(res.percent, 50);
  assert.strictEqual(res.allDone, false);
  assert.ok(Math.abs(res.circumference - expectedCirc) < 1e-9);
  assert.ok(Math.abs(res.dashOffset - expectedCirc * 0.5) < 1e-9);
});

check('全部完成及 done > total 时钳位到 100% 与 dashOffset === 0', () => {
  const exact = computeTaskRingMetrics(3, 3);
  assert.strictEqual(exact.percent, 100);
  assert.strictEqual(exact.allDone, true);
  assert.strictEqual(exact.dashOffset, 0);

  const clamped = computeTaskRingMetrics(5, 3);
  assert.strictEqual(clamped.percent, 100);
  assert.strictEqual(clamped.allDone, true);
  assert.strictEqual(clamped.dashOffset, 0);

  const neg = computeTaskRingMetrics(-2, 3);
  assert.strictEqual(neg.percent, 0);
  assert.strictEqual(neg.allDone, false);
  assert.strictEqual(neg.dashOffset, neg.circumference);
});

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
