// renderer.js 运行时冒烟测试：直接加载真实 src/renderer.js，
// 回归拦截未定义符号、编辑态 Esc 退出预览、以及预览态复选框点击勾选。
// 运行: node tests/test-renderer-smoke.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const NoteUtils = require('../src/noteUtils');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      const next = force === undefined ? !set.has(c) : Boolean(force);
      if (next) set.add(c);
      else set.delete(c);
      return next;
    },
    contains: (c) => set.has(c),
    [Symbol.iterator]: () => set.values()
  };
}

function makeElement(id = '') {
  const listeners = new Map();
  const attrs = new Map();
  let html = '';
  let cachedCheckboxes = [];

  const el = {
    id,
    tagName: id === 'memoTextarea' ? 'TEXTAREA' : id === 'memoTitleInput' ? 'INPUT' : 'DIV',
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    title: '',
    selectionStart: 0,
    selectionEnd: 0,
    style: { display: '' },
    classList: makeClassList(),
    children: [],
    set innerHTML(val) {
      html = String(val);
      cachedCheckboxes = [];
      const re = /class="preview-checkbox[^"]*"[^>]*data-line-index="(\d+)"/g;
      let match;
      while ((match = re.exec(html)) !== null) {
        const cb = makeElement('');
        cb.setAttribute('data-line-index', match[1]);
        cb.closest = (selector) => (selector === '.preview-checkbox' ? cb : null);
        cachedCheckboxes.push(cb);
      }
    },
    get innerHTML() {
      return html;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const ev = {
        target: el,
        preventDefault() {},
        stopPropagation() {},
        ...event
      };
      for (const fn of listeners.get(type) || []) {
        fn(ev);
      }
      return ev;
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    appendChild: (child) => {
      el.children.push(child);
      return child;
    },
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (id === 'memoPreview' && selector === '.preview-checkbox') {
        return cachedCheckboxes;
      }
      return [];
    },
    closest: () => null,
    focus: () => {},
    blur: () => {},
    click: () => el.dispatch('click'),
    setSelectionRange: (s, e) => {
      el.selectionStart = s;
      el.selectionEnd = e;
    }
  };
  return el;
}

const elements = new Map();
function getEl(id) {
  if (!elements.has(id)) {
    elements.set(id, makeElement(id));
  }
  return elements.get(id);
}

const docListeners = new Map();
const documentMock = {
  body: makeElement('body'),
  documentElement: makeElement('html'),
  activeElement: null,
  getElementById: getEl,
  querySelectorAll: () => [],
  createElement: () => makeElement(''),
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  }
};

const updateCalls = [];
const sandbox = {
  console,
  NoteUtils,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  document: documentMock,
  window: null,
  navigator: { clipboard: { writeText: async () => {} } },
  getComputedStyle: () => ({}),
  Element: function Element() {}
};
sandbox.window = {
  ...sandbox,
  NoteUtils,
  getSelection: () => ({ toString: () => '' }),
  addEventListener: () => {},
  memoAPI: {
    noteId: 'note-smoke',
    getNoteData: async () => ({
      id: 'note-smoke',
      pages: [{ title: '测试页', content: '- [ ] 买牛奶 @15m\n- [x] 写报告' }],
      currentPageIndex: 0,
      color: 'yellow',
      opacityPreset: 'solid',
      isPinned: false,
      isShaded: false
    }),
    updateNote: async (_id, fields) => {
      updateCalls.push(fields);
      return true;
    },
    getStoreStatus: async () => ({ dirty: false, readOnly: false, degraded: false }),
    onStoreHealth: async () => () => {},
    onFlushBeforeClose: async () => () => {},
    onFlushBeforeQuit: async () => () => {},
    onFocusPage: async () => () => {},
    onDockChanged: async () => () => {},
    onDockExpanded: async () => () => {},
    onClipboardCaptured: async () => () => {},
    onCollectorStopped: async () => () => {}
  }
};
sandbox.globalThis = sandbox.window;

const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
vm.runInNewContext(code, sandbox, { filename: 'src/renderer.js' });

const memoTextarea = getEl('memoTextarea');
const memoPreview = getEl('memoPreview');
const memoTitleInput = getEl('memoTitleInput');

async function run() {
  await sandbox.initNote();

  // 1. 初始非空页应处于预览态，且每个 .preview-checkbox 必须带有 data-fingerprint
  assert.strictEqual(memoTextarea.style.display, 'none');
  assert.strictEqual(memoPreview.style.display, 'block');
  const checkboxes = memoPreview.querySelectorAll('.preview-checkbox');
  assert.strictEqual(checkboxes.length, 2);
  assert.ok(checkboxes[0].getAttribute('data-fingerprint'), 'checkbox 必须写入 data-fingerprint');

  // 2. 预览态点击待办复选框应能正常勾选并触发保存与重渲染
  memoPreview.dispatch('click', { target: checkboxes[0] });
  assert.ok(memoTextarea.value.startsWith('- [x] 买牛奶 @15m'), '点击复选框后应翻转为 [x]');
  assert.strictEqual(memoPreview.querySelectorAll('.preview-checkbox').length, 2);

  // 3. 正文编辑态按 Esc 应退出编辑态回到预览
  sandbox.switchToEditMode(0);
  assert.strictEqual(memoTextarea.style.display, 'block');
  assert.strictEqual(memoPreview.style.display, 'none');
  memoTextarea.dispatch('keydown', { key: 'Escape', isComposing: false });
  assert.strictEqual(memoTextarea.style.display, 'none', '正文按 Esc 后必须隐藏编辑器');
  assert.strictEqual(memoPreview.style.display, 'block', '正文按 Esc 后必须显示预览');

  // 4. 标题编辑态按 Esc 也应退出编辑态回到预览
  sandbox.switchToEditMode(0);
  assert.strictEqual(memoTextarea.style.display, 'block');
  memoTitleInput.dispatch('keydown', { key: 'Escape', isComposing: false });
  assert.strictEqual(memoTextarea.style.display, 'none', '标题按 Esc 后必须隐藏编辑器');
  assert.strictEqual(memoPreview.style.display, 'block', '标题按 Esc 后必须显示预览');

  console.log('ALL PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
