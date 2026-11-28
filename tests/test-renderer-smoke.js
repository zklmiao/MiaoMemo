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
  let cachedTimerPills = [];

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
      cachedTimerPills = [];
      const re = /class="preview-checkbox[^"]*"[^>]*data-line-index="(\d+)"/g;
      let match;
      while ((match = re.exec(html)) !== null) {
        const cb = makeElement('');
        cb.setAttribute('data-line-index', match[1]);
        cb.closest = (selector) => (selector === '.preview-checkbox' ? cb : null);
        cachedCheckboxes.push(cb);
      }
      const timerRe = /class="p-timer-pill"[^>]*data-timer-key="([^"]+)"[^>]*data-spec="([^"]+)"[^>]*data-state="([^"]+)"[^>]*>[\s\S]*?<span class="timer-label">([^<]*)<\/span>/g;
      while ((match = timerRe.exec(html)) !== null) {
        const pill = makeElement('');
        const labelEl = makeElement('');
        labelEl.textContent = match[4];
        pill.setAttribute('data-timer-key', match[1]);
        pill.setAttribute('data-spec', match[2]);
        pill.setAttribute('data-state', match[3]);
        pill.querySelector = (selector) => (selector === '.timer-label' ? labelEl : null);
        pill.closest = (selector) => (selector === '.p-timer-pill' ? pill : null);
        cachedTimerPills.push(pill);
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
      if (id === 'memoPreview' && selector === '.p-timer-pill') {
        return cachedTimerPills;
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

const skinChoiceButtons = ['receipt', 'street', 'luggage', 'retro'].map((skin) => {
  const btn = makeElement('');
  btn.setAttribute('data-skin', skin);
  return btn;
});

const docListeners = new Map();
const documentMock = {
  body: makeElement('body'),
  documentElement: makeElement('html'),
  activeElement: null,
  getElementById: getEl,
  querySelectorAll: (selector) => {
    if (selector === '.skin-choice[data-skin]') {
      return skinChoiceButtons;
    }
    return [];
  },
  createElement: () => makeElement(''),
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  }
};

const updateCalls = [];
const dockCalls = [];
let collectorMockEnabled = false;
let tickCallback = null;
let mockNow = 1700000000000;
class MockDate extends Date {
  static now() {
    return mockNow;
  }
  constructor(...args) {
    super(...(args.length ? args : [mockNow]));
  }
}
const sandbox = {
  console,
  NoteUtils,
  Date: MockDate,
  setTimeout,
  clearTimeout,
  setInterval: (fn) => {
    tickCallback = fn;
    return 1;
  },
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
    onCollectorStopped: async () => () => {},
    setNoteDockState: async (_id, edge, collapsed) => {
      dockCalls.push({ edge, collapsed });
    },
    setClipboardCollector: async (_id, enabled) => {
      collectorMockEnabled = Boolean(enabled);
      return collectorMockEnabled;
    }
  }
};
sandbox.globalThis = sandbox.window;

const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
vm.runInNewContext(code, sandbox, { filename: 'src/renderer.js' });

const memoTextarea = getEl('memoTextarea');
const memoPreview = getEl('memoPreview');
const memoTitleInput = getEl('memoTitleInput');
const opacityBadge = getEl('opacityBadge');
const skinStampBadge = getEl('skinStampBadge');
const retroCatStatus = getEl('retroCatStatus');

async function run() {
  await sandbox.initNote();

  // 1. 初始非空页应处于预览态，默认皮肤为 skin-receipt，且每个 .preview-checkbox 必须带有 data-fingerprint
  assert.strictEqual(memoTextarea.style.display, 'none');
  assert.strictEqual(memoPreview.style.display, 'block');
  assert.ok(documentMock.body.classList.contains('skin-receipt'), 'initNote 默认应应用 skin-receipt');
  assert.strictEqual(opacityBadge.textContent, 'NO.01 · 实纸');
  assert.strictEqual(skinStampBadge.hidden, true);
  assert.strictEqual(retroCatStatus.textContent, '=^..^=');
  const checkboxes = memoPreview.querySelectorAll('.preview-checkbox');
  assert.strictEqual(checkboxes.length, 2);
  assert.ok(checkboxes[0].getAttribute('data-fingerprint'), 'checkbox 必须写入 data-fingerprint');

  // 2. 预览态点击待办复选框应能正常勾选并触发保存与重渲染；全勾后显示完结印章与像素猫
  memoPreview.dispatch('click', { target: checkboxes[0] });
  assert.ok(memoTextarea.value.startsWith('- [x] 买牛奶 @15m'), '点击复选框后应翻转为 [x]');
  assert.strictEqual(memoPreview.querySelectorAll('.preview-checkbox').length, 2);
  assert.strictEqual(skinStampBadge.hidden, false, 'receipt 皮肤全勾待办在预览态应显示完结印章');
  assert.strictEqual(skinStampBadge.textContent, '完结 · MIAO');
  assert.strictEqual(retroCatStatus.textContent, '=^･ω･^= ♪');

  // 3. 左键点击外观入口按钮可打开浮层，并可切换皮肤（street / luggage / retro）
  const colorTriggerBtn = getEl('colorTriggerBtn');
  const swatchPopover = getEl('swatchPopover');
  colorTriggerBtn.dispatch('click', { detail: 1 });
  assert.ok(swatchPopover.classList.contains('open'), '点击外观入口应打开浮层');

  skinChoiceButtons[1].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(documentMock.body.classList.contains('skin-street'));
  assert.ok(!documentMock.body.classList.contains('skin-receipt'));
  assert.strictEqual(opacityBadge.textContent, 'SIDE 01/01');
  assert.strictEqual(skinStampBadge.hidden, false);
  assert.strictEqual(skinStampBadge.textContent, '★ ALL CLEAR!');
  assert.ok(updateCalls.some((u) => u.skin === 'street'), '点击皮肤按钮应触发 updateNote({ skin: "street" })');

  skinChoiceButtons[2].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(documentMock.body.classList.contains('skin-luggage'));
  assert.strictEqual(opacityBadge.textContent, 'TAG 01/01 · 实纸');
  assert.strictEqual(skinStampBadge.hidden, false);
  assert.strictEqual(skinStampBadge.textContent, '✓ CHECKED');
  assert.ok(updateCalls.some((u) => u.skin === 'luggage'));

  skinChoiceButtons[3].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(documentMock.body.classList.contains('skin-retro'));
  assert.strictEqual(opacityBadge.textContent, 'MiaoMemo 1/1');
  assert.strictEqual(skinStampBadge.hidden, true, 'retro 皮肤不显示 #skinStampBadge');
  assert.strictEqual(retroCatStatus.textContent, '=^･ω･^= ♪');
  assert.ok(updateCalls.some((u) => u.skin === 'retro'));

  // 4. 正文编辑态按 Esc 应退出编辑态回到预览（且编辑态隐藏印章，回到预览后恢复）
  sandbox.applySkin('receipt');
  sandbox.switchToEditMode(0);
  assert.strictEqual(memoTextarea.style.display, 'block');
  assert.strictEqual(memoPreview.style.display, 'none');
  assert.strictEqual(skinStampBadge.hidden, true, '编辑态必须隐藏 #skinStampBadge');
  memoTextarea.dispatch('keydown', { key: 'Escape', isComposing: false });
  assert.strictEqual(memoTextarea.style.display, 'none', '正文按 Esc 后必须隐藏编辑器');
  assert.strictEqual(memoPreview.style.display, 'block', '正文按 Esc 后必须显示预览');
  assert.strictEqual(skinStampBadge.hidden, false, '退回预览后全勾待办应恢复印章');

  // 5. 标题编辑态按 Esc 也应退出编辑态回到预览
  sandbox.switchToEditMode(0);
  assert.strictEqual(memoTextarea.style.display, 'block');
  memoTitleInput.dispatch('keydown', { key: 'Escape', isComposing: false });
  assert.strictEqual(memoTextarea.style.display, 'none', '标题按 Esc 后必须隐藏编辑器');
  assert.strictEqual(memoPreview.style.display, 'block', '标题按 Esc 后必须显示预览');

  // 6. 倒计时响铃态下像素小黑猫切换为警戒表情
  getEl('memoContainer').classList.add('timer-ringing');
  sandbox.updateSkinCelebration();
  assert.strictEqual(retroCatStatus.textContent, '=^ÒωÓ^= !');
  getEl('memoContainer').classList.remove('timer-ringing');

  // 7. 点击贴边按钮立即收起为 26px 竖条，点击 #edgeEar 立即展开
  const dockBtn = getEl('dockBtn');
  const edgeEar = getEl('edgeEar');
  dockBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(documentMock.body.classList.contains('dock-right'));
  assert.ok(documentMock.body.classList.contains('dock-collapsed'));
  assert.ok(dockCalls.some((c) => c.edge === 'right' && c.collapsed === true));

  edgeEar.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(documentMock.body.classList.contains('dock-right'));
  assert.ok(!documentMock.body.classList.contains('dock-collapsed'));
  assert.ok(dockCalls.some((c) => c.edge === 'right' && c.collapsed === false));

  // 8. 开启剪贴板收集后，#collectorBtn aria-pressed="true" 且 #liveBanner 展示实心收集条
  const collectorBtn = getEl('collectorBtn');
  const liveBanner = getEl('liveBanner');
  const liveBannerText = getEl('liveBannerText');
  collectorBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(collectorBtn.getAttribute('aria-pressed'), 'true');
  assert.strictEqual(liveBanner.hidden, false);
  assert.ok(liveBanner.classList.contains('mode-collector'));
  assert.strictEqual(liveBannerText.textContent, '剪贴板收集中 · 已捕获 0 条');

  // 9. 倒计时到点后触发 data-state="due"、timer-ringing、mode-timer、edge-ear-dot.ringing 与 =^ÒωÓ^= !
  const uncheckedCb = memoPreview.querySelectorAll('.preview-checkbox')[0];
  memoPreview.dispatch('click', { target: uncheckedCb });
  assert.ok(memoTextarea.value.startsWith('- [ ] 买牛奶 @15m'), '取消勾选后应恢复为 [ ] 以继续倒计时');
  mockNow += 16 * 60 * 1000;
  assert.strictEqual(typeof tickCallback, 'function');
  tickCallback();
  const duePills = memoPreview.querySelectorAll('.p-timer-pill');
  assert.strictEqual(duePills.length, 1);
  assert.strictEqual(duePills[0].getAttribute('data-state'), 'due');
  assert.strictEqual(duePills[0].querySelector('.timer-label').textContent, '🔔 到点');
  assert.ok(getEl('memoContainer').classList.contains('timer-ringing'));
  assert.ok(getEl('edgeEarDot').classList.contains('ringing'));
  assert.ok(liveBanner.classList.contains('mode-timer'));
  assert.strictEqual(retroCatStatus.textContent, '=^ÒωÓ^= !');

  // 10. 方案 B 置顶按钮文案随皮肤与置顶状态同步，且 luggage 鸡眼孔仍正常触发置顶
  const pinBtn = getEl('pinBtn');
  const luggageEyeletBtn = getEl('luggageEyeletBtn');
  sandbox.applySkin('receipt');
  assert.strictEqual(pinBtn.textContent, 'PIN');
  pinBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(pinBtn.textContent, 'PINNED');
  assert.strictEqual(pinBtn.getAttribute('aria-pressed'), 'true');

  sandbox.applySkin('street');
  assert.strictEqual(pinBtn.textContent, '★ PIN!');
  pinBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(pinBtn.textContent, 'PIN');
  assert.strictEqual(pinBtn.getAttribute('aria-pressed'), 'false');

  sandbox.applySkin('retro');
  assert.strictEqual(pinBtn.textContent, '□');
  pinBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(pinBtn.textContent, '■');

  sandbox.applySkin('luggage');
  luggageEyeletBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(pinBtn.getAttribute('aria-pressed'), 'false', '点击黄铜鸡眼孔应通过 pinBtn 切换置顶为 false');
  assert.strictEqual(luggageEyeletBtn.getAttribute('aria-pressed'), 'false');
  assert.ok(!luggageEyeletBtn.classList.contains('pinned'));
  luggageEyeletBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(pinBtn.getAttribute('aria-pressed'), 'true', '再次点击黄铜鸡眼孔应切换置顶为 true');
  assert.strictEqual(luggageEyeletBtn.getAttribute('aria-pressed'), 'true');
  assert.ok(luggageEyeletBtn.classList.contains('pinned'));

  console.log('ALL PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
