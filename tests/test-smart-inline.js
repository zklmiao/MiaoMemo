// 行内智能微组件三件套真模块测试：直测 noteUtils.js。
// 覆盖：formatSmartUrl / parseTimerSpec / 代码胶囊 + 短链 + 倒计时 + 强调组合渲染。
// 运行: node tests/test-smart-inline.js
const assert = require('node:assert');
const {
  formatSmartUrl,
  parseTimerSpec,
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

check('formatSmartUrl 去掉 www. 并保留最后 1~2 段路径', () => {
  assert.deepStrictEqual(
    formatSmartUrl('https://www.github.com/zklmiao/MiaoMemo/pull/42'),
    {
      host: 'github.com',
      tail: 'pull/42',
      fullUrl: 'https://www.github.com/zklmiao/MiaoMemo/pull/42'
    }
  );
  assert.deepStrictEqual(
    formatSmartUrl('https://example.com/'),
    {
      host: 'example.com',
      tail: '',
      fullUrl: 'https://example.com/'
    }
  );
  assert.deepStrictEqual(
    formatSmartUrl('https://example.com/?tab=overview#top'),
    {
      host: 'example.com',
      tail: '?…',
      fullUrl: 'https://example.com/?tab=overview#top'
    }
  );
});

check('formatSmartUrl 超过 18 字符的长路径自动截断并加省略号', () => {
  const res = formatSmartUrl('https://docs.example.com/guide/very-long-segment-name-here');
  assert.strictEqual(res.host, 'docs.example.com');
  assert.ok(res.tail.endsWith('…'));
  assert.strictEqual(res.tail.length, 18);
});

check('parseTimerSpec 解析时长型并拦截越界值', () => {
  assert.strictEqual(parseTimerSpec('15m').totalSeconds, 900);
  assert.strictEqual(parseTimerSpec('@45s').totalSeconds, 45);
  assert.strictEqual(parseTimerSpec('2h').totalSeconds, 7200);
  assert.strictEqual(parseTimerSpec('24h').totalSeconds, 86400);
  assert.strictEqual(parseTimerSpec('0s'), null);
  assert.strictEqual(parseTimerSpec('999h'), null);
  assert.strictEqual(parseTimerSpec('abc'), null);
});

check('parseTimerSpec 解析时刻型 14:30 返回正整数秒（当日与跨日）', () => {
  const before = new Date(2026, 10, 28, 14, 0, 0, 0);
  const resBefore = parseTimerSpec('14:30', before);
  assert.strictEqual(resBefore.kind, 'clock');
  assert.strictEqual(resBefore.totalSeconds, 1800);

  const after = new Date(2026, 10, 28, 15, 0, 0, 0);
  const resAfter = parseTimerSpec('14:30', after);
  assert.strictEqual(resAfter.kind, 'clock');
  assert.strictEqual(resAfter.totalSeconds, 23 * 3600 + 1800);
  assert.ok(Number.isInteger(resAfter.totalSeconds) && resAfter.totalSeconds > 0);
});

check('组合渲染：代码胶囊 + 短链胶囊 + 倒计时 + 粗体互不污染，代码与邮箱不误触发', () => {
  const html = parseMarkdownInline(
    '运行 `npm test` 并查看 https://github.com/a/b @15m **粗体**',
    { lineIndex: 3 }
  );
  assert.ok(html.includes('class="inline-code p-code-chip"'));
  assert.ok(html.includes('data-copy="npm test"'));
  assert.ok(html.includes('class="preview-link p-link-pill"'));
  assert.ok(html.includes('<span class="p-link-domain">github.com</span><span class="p-link-sep">›</span><span class="p-link-path">a/b</span>'));
  assert.ok(html.includes('class="p-timer-pill"'));
  assert.ok(html.includes('data-timer-key="3:15m"'));
  assert.ok(html.includes('<span class="timer-label">15:00</span>'));
  assert.ok(html.includes('<strong>粗体</strong>'));

  const protectedHtml = parseMarkdownInline('代码 `@15m` 与邮箱 test@15m.com 与无效 @0s @999h');
  assert.ok(!protectedHtml.includes('p-timer-pill'), '代码内与邮箱与越界计时器绝不可解析为计时器胶囊');
  assert.ok(protectedHtml.includes('data-copy="@15m"'));
  assert.ok(protectedHtml.includes('test@15m.com'));
  assert.ok(protectedHtml.includes('@0s'));
  assert.ok(protectedHtml.includes('@999h'));
});

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
