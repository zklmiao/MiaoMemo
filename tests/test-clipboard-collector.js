// 剪贴板连环收集追加格式化纯函数真模块测试：直测 noteUtils.js。
// 运行: node tests/test-clipboard-collector.js
const assert = require('node:assert');
const { appendCollectedClip } = require('../src/noteUtils');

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

check('空页起始直接写入规范化文本且不留多余前缀', () => {
  const res = appendCollectedClip('', '  https://example.com/a  \n');
  assert.deepStrictEqual(res, {
    content: 'https://example.com/a',
    appendedLineIndex: 0
  });
});

check('待办清单页自动续接 - [ ] 并把多行剪贴板折叠为单行任务', () => {
  const res = appendCollectedClip('- [x] 已完成\n- [ ] 待办 1  \n', '  第一行\r\n  第二行  \n\n  第三行');
  assert.deepStrictEqual(res, {
    content: '- [x] 已完成\n- [ ] 待办 1\n- [ ] 第一行 第二行 第三行',
    appendedLineIndex: 2
  });
});

check('普通文本页单行直接换行追加，无序列表页续接列表项', () => {
  const plain = appendCollectedClip('会议记录', '补充要点');
  assert.deepStrictEqual(plain, {
    content: '会议记录\n补充要点',
    appendedLineIndex: 1
  });

  const list = appendCollectedClip('- 条目一', '条目二');
  assert.deepStrictEqual(list, {
    content: '- 条目一\n- 条目二',
    appendedLineIndex: 1
  });
});

check('普通文本页追加多行内容时折叠多余空行并与上文空一行分隔', () => {
  const multi = appendCollectedClip('标题段落', 'line 1\n\n  \nline 2');
  assert.deepStrictEqual(multi, {
    content: '标题段落\n\nline 1\nline 2',
    appendedLineIndex: 2
  });
});

check('纯空白剪贴板文本原样返回且 appendedLineIndex === -1', () => {
  const empty = appendCollectedClip('保留原文', '   \r\n\t  ');
  assert.deepStrictEqual(empty, {
    content: '保留原文',
    appendedLineIndex: -1
  });
});

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
