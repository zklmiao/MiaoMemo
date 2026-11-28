// parseMarkdownInline 真模块测试：直测 noteUtils.js 的行内强调扫描器。
// 覆盖：三重强调、混合强调、嵌套、未配对标记、长 run、HTML 转义。
// 运行: node tests/test-markdown-inline.js
const assert = require('node:assert');
const { parseMarkdownInline, escapeHtml } = require('../src/noteUtils');

const cases = [
  // 三重强调：平衡嵌套，无裸星号
  { name: '三重强调', input: '***important***', expect: '<strong><em>important</em></strong>' },
  // 混合强调：同行独立 span
  { name: '同行粗体+斜体', input: '**bold** and *italic*', expect: '<strong>bold</strong> and <em>italic</em>' },
  // 粗体内嵌斜体（闭合 run 跨层消耗）
  { name: '粗体嵌套斜体', input: '**bold and *italic***', expect: '<strong>bold and <em>italic</em></strong>' },
  // 斜体内嵌粗体
  { name: '斜体嵌套粗体', input: '*outer **inner** outer*', expect: '<em>outer <strong>inner</strong> outer</em>' },
  // 未配对：保持字面
  { name: '未配对双星', input: '**abc', expect: '**abc' },
  { name: '未配对单星', input: 'a *b', expect: 'a *b' },
  // 内层闭合成功，外层 opener 回退为字面（标签仍平衡）
  { name: '仅内层闭合', input: '**a *b*', expect: '**a <em>b</em>' },
  // 闭合 run 无法被完全消耗（1 星关不动 2 星的 strong）→ 整个 run 字面，opener 全部回退
  { name: '闭合run跨层不足', input: '**a *b**', expect: '**a *b**' },
  // 普通成对
  { name: '成对粗体', input: '**bold**', expect: '<strong>bold</strong>' },
  { name: '成对斜体', input: '*italic*', expect: '<em>italic</em>' },
  // 超过 3 个星号的 run 不参与语法
  { name: '四星保持字面', input: '****x****', expect: '****x****' },
  // HTML 先转义，标签不生效
  { name: 'HTML转义', input: '<script>alert(1)</script>', expect: '&lt;script&gt;alert(1)&lt;/script&gt;' },
  { name: '属性转义', input: 'a"b\'c&d', expect: 'a&quot;b&#039;c&amp;d' },
  // 空串
  { name: '空串', input: '', expect: '' },
  // 行内代码与删除线（#2 一键复制胶囊）
  {
    name: '行内代码',
    input: '输入 `- [ ] 任务` 即可',
    expect: '输入 <code class="inline-code p-code-chip" role="button" tabindex="0" data-copy="- [ ] 任务" title="单击复制"><span class="code-text">- [ ] 任务</span><span class="copy-glyph" aria-hidden="true">⧉</span></code> 即可'
  },
  {
    name: '行内代码保护内部星号与HTML',
    input: '`**<b>**`',
    expect: '<code class="inline-code p-code-chip" role="button" tabindex="0" data-copy="**&lt;b&gt;**" title="单击复制"><span class="code-text">**&lt;b&gt;**</span><span class="copy-glyph" aria-hidden="true">⧉</span></code>'
  },
  { name: '未闭合反引号保持字面', input: 'a `b', expect: 'a `b' },
  { name: '删除线', input: '~~旧版~~ 新版', expect: '<del>旧版</del> 新版' },
  {
    name: '行内代码+粗体+删除线混合',
    input: '**完成** `npm test` ~~跳过~~',
    expect: '<strong>完成</strong> <code class="inline-code p-code-chip" role="button" tabindex="0" data-copy="npm test" title="单击复制"><span class="code-text">npm test</span><span class="copy-glyph" aria-hidden="true">⧉</span></code> <del>跳过</del>'
  },
  // 行内 URL 自动识别与安全边界（#4 长链接智能胶囊）
  {
    name: '普通HTTPS链接与Query转义',
    input: 'https://example.com/a?b=1&c=2',
    expect: '<a class="preview-link p-link-pill" href="https://example.com/a?b=1&amp;c=2" data-url="https://example.com/a?b=1&amp;c=2" title="https://example.com/a?b=1&amp;c=2\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">example.com</span><span class="p-link-sep">›</span><span class="p-link-path">a</span></span></a>'
  },
  {
    name: 'HTTP链接与中文句号剥离',
    input: '看 https://a.com/x。',
    expect: '看 <a class="preview-link p-link-pill" href="https://a.com/x" data-url="https://a.com/x" title="https://a.com/x\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">a.com</span><span class="p-link-sep">›</span><span class="p-link-path">x</span></span></a>。'
  },
  {
    name: '链接后跟中文逗号与右括号',
    input: '（参考 http://a.com/y，详情）',
    expect: '（参考 <a class="preview-link p-link-pill" href="http://a.com/y" data-url="http://a.com/y" title="http://a.com/y\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">a.com</span><span class="p-link-sep">›</span><span class="p-link-path">y</span></span></a>，详情）'
  },
  {
    name: '英文括号包裹链接与平衡括号保留',
    input: '(https://a.com/x) 和 https://en.wikipedia.org/wiki/Foo_(bar)',
    expect: '(<a class="preview-link p-link-pill" href="https://a.com/x" data-url="https://a.com/x" title="https://a.com/x\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">a.com</span><span class="p-link-sep">›</span><span class="p-link-path">x</span></span></a>) 和 <a class="preview-link p-link-pill" href="https://en.wikipedia.org/wiki/Foo_(bar)" data-url="https://en.wikipedia.org/wiki/Foo_(bar)" title="https://en.wikipedia.org/wiki/Foo_(bar)\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">en.wikipedia.org</span><span class="p-link-sep">›</span><span class="p-link-path">wiki/Foo_(bar)</span></span></a>'
  },
  {
    name: '行内代码内URL保持纯文本',
    input: '`https://a.com`',
    expect: '<code class="inline-code p-code-chip" role="button" tabindex="0" data-copy="https://a.com" title="单击复制"><span class="code-text">https://a.com</span><span class="copy-glyph" aria-hidden="true">⧉</span></code>'
  },
  {
    name: '危险协议不转为链接',
    input: 'javascript:alert(1) 与 file:///C:/a.txt 与 data:text/html,<b>x</b>',
    expect: 'javascript:alert(1) 与 file:///C:/a.txt 与 data:text/html,&lt;b&gt;x&lt;/b&gt;'
  },
  {
    name: '强调与链接同行',
    input: '**文档** https://a.com',
    expect: '<strong>文档</strong> <a class="preview-link p-link-pill" href="https://a.com" data-url="https://a.com" title="https://a.com\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">a.com</span></span></a>'
  },
  {
    name: '粗体包裹链接',
    input: '**https://a.com**',
    expect: '<strong><a class="preview-link p-link-pill" href="https://a.com" data-url="https://a.com" title="https://a.com\n左键打开 · 右键复制链接"><span class="p-link-icon" aria-hidden="true">↗</span><span class="p-link-text"><span class="p-link-domain">a.com</span></span></a></strong>'
  },
];

let failed = 0;
for (const c of cases) {
  try {
    assert.strictEqual(parseMarkdownInline(c.input), c.expect);
    console.log(`PASS: ${c.name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL: ${c.name}\n  expect=${JSON.stringify(c.expect)}\n  got=${JSON.stringify(e.actual)}`);
  }
}

// 回归（任务 1.3）：粗体与斜体同行的输出不得含裸星号、不得有未配对标签
try {
  const mixed = parseMarkdownInline('**加粗** 与 *倾斜* 以及 ***两者***');
  const expected = '<strong>加粗</strong> 与 <em>倾斜</em> 以及 <strong><em>两者</em></strong>';
  assert.strictEqual(mixed, expected);
  assert.ok(!mixed.includes('*'), '输出不得残留裸星号');
  const opens = (mixed.match(/<(strong|em)>/g) || []).length;
  const closes = (mixed.match(/<\/(strong|em)>/g) || []).length;
  assert.strictEqual(opens, closes, '开合标签数量必须相等');
  console.log('PASS: 混合强调回归（无裸星号、标签平衡）');
} catch (e) {
  failed++;
  console.error(`FAIL: 混合强调回归: ${e.message}`);
}

// escapeHtml 导出自检（renderer 降级路径也依赖同一实现）
try {
  assert.strictEqual(escapeHtml('<b>'), '&lt;b&gt;');
  console.log('PASS: escapeHtml 导出');
} catch (e) {
  failed++;
  console.error(`FAIL: escapeHtml 导出: ${e.message}`);
}

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
