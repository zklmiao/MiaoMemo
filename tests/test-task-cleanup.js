// removeCompletedTasks 真模块测试：直测 noteUtils.js 的已完成任务清理函数。
// 运行: node tests/test-task-cleanup.js
const assert = require('node:assert');
const { removeCompletedTasks } = require('../src/noteUtils');

const cases = [
  {
    name: '混合待办与已完成项仅删除已完成（含大写X与缩进子任务）',
    input: [
      '# 今日清单',
      '- [ ] 未完成 A',
      '- [x] 已完成 B',
      '  - [X] 缩进已完成子任务',
      '  - [ ] 缩进待办子任务',
      '普通说明文本'
    ].join('\n'),
    expect: {
      content: [
        '# 今日清单',
        '- [ ] 未完成 A',
        '  - [ ] 缩进待办子任务',
        '普通说明文本'
      ].join('\n'),
      removedCount: 2
    }
  },
  {
    name: '全部完成后返回空串与准确计数',
    input: '- [x] 第一项\n- [X] 第二项\n  - [x] 子项',
    expect: {
      content: '',
      removedCount: 3
    }
  },
  {
    name: '无已完成项时原样返回且 removedCount === 0',
    input: '\n第一段\n\n\n\n- [ ] 待办\n\n',
    expect: {
      content: '\n第一段\n\n\n\n- [ ] 待办\n\n',
      removedCount: 0
    }
  },
  {
    name: '清理产生3个以上连续空行压缩为2个，并去除首尾多余空行但保留段落空行',
    input: [
      '- [x] 顶部完成项',
      '',
      '第一段',
      '',
      '- [x] 中间完成 1',
      '',
      '- [x] 中间完成 2',
      '',
      '第二段',
      '',
      '第三段',
      '',
      '- [x] 底部完成项'
    ].join('\n'),
    expect: {
      content: [
        '第一段',
        '',
        '',
        '第二段',
        '',
        '第三段'
      ].join('\n'),
      removedCount: 4
    }
  },
  {
    name: '空输入返回空串与 0',
    input: '',
    expect: {
      content: '',
      removedCount: 0
    }
  }
];

let failed = 0;
for (const c of cases) {
  try {
    const actual = removeCompletedTasks(c.input);
    assert.deepStrictEqual(actual, c.expect);
    console.log(`PASS: ${c.name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL: ${c.name}\n  expect=${JSON.stringify(c.expect)}\n  got=${JSON.stringify(e.actual)}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} 个断言失败`);
  process.exit(1);
}
console.log('\n全部通过');
