const noteId = window.memoAPI.noteId;

const memoContainer = document.getElementById('memoContainer');
const memoHeader = document.getElementById('memoHeader');
const memoTextarea = document.getElementById('memoTextarea');
const memoPreview = document.getElementById('memoPreview');
const memoTitleInput = document.getElementById('memoTitleInput');

const pinBtn = document.getElementById('pinBtn');
const luggageEyeletBtn = document.getElementById('luggageEyeletBtn');
const dockBtn = document.getElementById('dockBtn');
const collectorBtn = document.getElementById('collectorBtn');
const skinStampBadge = document.getElementById('skinStampBadge');
const retroCatStatus = document.getElementById('retroCatStatus');
const edgeEar = document.getElementById('edgeEar');
const edgeEarDot = document.getElementById('edgeEarDot');
const edgeEarTitle = document.getElementById('edgeEarTitle');
const edgeEarTimer = document.getElementById('edgeEarTimer');
const edgeEarProgress = document.getElementById('edgeEarProgress');
const closeBtn = document.getElementById('closeBtn');
const colorTriggerBtn = document.getElementById('colorTriggerBtn');
const opacityBadge = document.getElementById('opacityBadge');
const shadeTitleEl = document.getElementById('shadeTitle');
const swatchPopover = document.getElementById('swatchPopover');
const liveBanner = document.getElementById('liveBanner');
const liveBannerText = document.getElementById('liveBannerText');
const liveBannerBtn = document.getElementById('liveBannerBtn');
const taskPieProgress = document.getElementById('taskPieProgress');
const taskPieArc = document.getElementById('taskPieArc');
const taskPieText = document.getElementById('taskPieText');

const contextMenu = document.getElementById('contextMenu');
const menuNewNote = document.getElementById('menuNewNote');
const menuCopyPage = document.getElementById('menuCopyPage');
const menuClearDone = document.getElementById('menuClearDone');
const menuDetachPage = document.getElementById('menuDetachPage');
const menuQuitApp = document.getElementById('menuQuitApp');
const themeSubmenu = document.getElementById('themeSubmenu');
const opacitySegmented = document.getElementById('opacitySegmented');

const pagesMenu = document.getElementById('pagesMenu');
const pagesMenuList = document.getElementById('pagesMenuList');
const pageIndicatorContainer = document.getElementById('pageIndicatorContainer');
const memoToast = document.getElementById('memoToast');

// Multi-page UI Element hooks
const prevPageBtn = document.getElementById('prevPageBtn');
const pageIndicator = document.getElementById('pageIndicator');
const nextPageBtn = document.getElementById('nextPageBtn');
const addPageBtn = document.getElementById('addPageBtn');
const deletePageBtn = document.getElementById('deletePageBtn');

const saveStatusEl = document.getElementById('saveStatus');
const pageMenuBtn = document.getElementById('pageMenuBtn');
const menuDeleteNote = document.getElementById('menuDeleteNote');
const noteDeleteOverlay = document.getElementById('noteDeleteOverlay');
const cancelDeleteNoteBtn = document.getElementById('cancelDeleteNoteBtn');
const confirmDeleteNoteBtn = document.getElementById('confirmDeleteNoteBtn');

const memoState = document.getElementById('memoState');
const memoStateMessage = document.getElementById('memoStateMessage');
const memoStateRetryBtn = document.getElementById('memoStateRetryBtn');
const memoStateCloseBtn = document.getElementById('memoStateCloseBtn');
const pageActionGuard = window.NoteUtils.createPageActionGuard();

// Note state
let currentSkin = 'receipt';
let currentOpacityPreset = 'solid';
let lastTaskCounts = { done: 0, total: 0 };
let isPinned = false;
let isShaded = false;
let shadeActionInFlight = false;
let dockEdge = null; // 'left' | 'right' | null
let isDockCollapsed = false;
let dockCollapseTimer = null;
let collectorEnabled = false;
let collectedCount = 0;
let lastFlashedLine = -1;
let flashClearTimer = null;

// Multi-page state: array of { title: string, content: string }
let notePages = [{ title: '', content: '' }];
let currentPageIndex = 0;
let lastDeletedPage = null;
let undoExpireTimer = null;
let nextPageUid = 1;
const pageUidMap = new WeakMap();

function ensurePageUid(page) {
  if (!page || typeof page !== 'object') return `p${nextPageUid++}`;
  let uid = pageUidMap.get(page);
  if (!uid) {
    uid = `p${nextPageUid++}`;
    pageUidMap.set(page, uid);
  }
  return uid;
}

function getActivePageUid() {
  const page = notePages[currentPageIndex];
  return page ? ensurePageUid(page) : 'p0';
}

function clearUndoExpireTimer() {
  if (undoExpireTimer) {
    clearTimeout(undoExpireTimer);
    undoExpireTimer = null;
  }
}

function clearLastDeletedPage(shouldHideUndoToast = false) {
  clearUndoExpireTimer();
  lastDeletedPage = null;
  if (shouldHideUndoToast && memoToast && !memoToast.hidden && memoToast.querySelector('.memo-toast-btn')) {
    hideToast(false);
  }
}

// Serialize IPC writes so a slow earlier save can never overwrite a newer one.
let saveChain = Promise.resolve();
let lastStoreHealth = null;
let lastUpdateFailed = false;

// --- Helpers (真实逻辑位于 noteUtils.js，经 <script> 以 window.NoteUtils 注入；此处取用全局，杜绝复刻漂移) ---
const NoteUtilsGlobal = (typeof window !== 'undefined' && window.NoteUtils) ? window.NoteUtils : null;

function extractTitleFromText(text, maxLen = 16) {
  if (NoteUtilsGlobal) {
    return NoteUtilsGlobal.extractTitleFromText(text, maxLen);
  }
  if (!text) return '';
  const firstLine = text.trim().split('\n')[0] || '';
  return firstLine.replace(/[#*`_\-]/g, '').trim().substring(0, maxLen);
}

function syncCurrentPage() {
  const existing = notePages[currentPageIndex];
  if (existing && typeof existing === 'object') {
    ensurePageUid(existing);
    existing.title = memoTitleInput.value;
    existing.content = memoTextarea.value;
  } else {
    const created = {
      title: memoTitleInput.value,
      content: memoTextarea.value
    };
    ensurePageUid(created);
    notePages[currentPageIndex] = created;
  }
}

function getThemeSwatches() {
  return document.querySelectorAll('.theme-swatch');
}

async function safeUpdateNote(fields) {
  // Deep-copy immediately: queued writes must not observe later page mutations.
  const payload = JSON.parse(JSON.stringify(fields));
  saveChain = saveChain
    .then(() => window.memoAPI.updateNote(noteId, payload))
    .then((result) => {
      // update_note returns false when the note no longer exists.
      lastUpdateFailed = result === false;
    })
    .catch((e) => {
      lastUpdateFailed = true;
      console.error('updateNote failed:', e);
    });
  return saveChain;
}

// Persist the current page immediately. Every input already queues an update,
// so this mainly guarantees ordering before page switches and window close.
// Returns false when the final update could not be delivered, so close/quit
// handlers can avoid acknowledging a flush that did not happen.
async function flushPendingSave() {
  syncCurrentPage();
  await safeUpdateNote({
    pages: notePages,
    currentPageIndex: currentPageIndex
  });
  return !lastUpdateFailed;
}

// --- Persistence health status -------------------------------------------------

function updateSaveStatus(health) {
  if (!saveStatusEl) return;
  lastStoreHealth = health || null;
  saveStatusEl.classList.remove('saving', 'error', 'readonly');

  // 后台写入线程失联时商店转为同步直写：数据仍会落盘，但要在状态里说明。
  const degradedNote = health && health.degraded
    ? '\n（后台写入器不可用，正在直接写入磁盘）'
    : '';

  if (!health) {
    saveStatusEl.textContent = '—';
    saveStatusEl.title = '保存状态';
    saveStatusEl.disabled = true;
    return;
  }

  if (health.readOnly) {
    saveStatusEl.textContent = '只读';
    saveStatusEl.classList.add('readonly');
    saveStatusEl.title = health.lastError || '数据库不可写';
    saveStatusEl.disabled = true;
    return;
  }

  if (health.lastError) {
    saveStatusEl.textContent = '保存失败 · 重试';
    saveStatusEl.classList.add('error');
    saveStatusEl.title = `${health.lastError}（点击重试）`;
    saveStatusEl.disabled = false;
    return;
  }

  if (health.dirty) {
    saveStatusEl.textContent = '保存中…';
    saveStatusEl.classList.add('saving');
    saveStatusEl.title = '正在写入磁盘' + degradedNote;
    saveStatusEl.disabled = true;
    return;
  }

  const time = health.lastSuccess
    ? new Date(health.lastSuccess).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  saveStatusEl.textContent = '已保存';
  saveStatusEl.title = (time ? `最后保存 ${time}` : '已保存') + degradedNote;
  saveStatusEl.disabled = true;
}

async function retrySaveFromStatus() {
  if (!lastStoreHealth || !lastStoreHealth.lastError || lastStoreHealth.readOnly) return;
  try {
    const health = await window.memoAPI.retrySave();
    lastUpdateFailed = false;
    updateSaveStatus(health);
  } catch (e) {
    console.error('retrySave failed:', e);
  }
}

if (saveStatusEl) {
  saveStatusEl.addEventListener('click', retrySaveFromStatus);
}

// --- Dialog focus management ---------------------------------------------------

function openDialog(overlay, initialFocusEl) {
  overlay._trigger = document.activeElement;
  overlay.classList.add('open');
  const focusTarget = initialFocusEl || overlay.querySelector('button');
  if (focusTarget) focusTarget.focus();
}

function closeDialog(overlay) {
  if (!overlay.classList.contains('open')) return;
  overlay.classList.remove('open');
  const trigger = overlay._trigger;
  if (trigger && typeof trigger.focus === 'function') trigger.focus();
  overlay._trigger = null;
}

function trapDialogFocus(overlay, e) {
  const focusables = [...overlay.querySelectorAll('button')].filter((b) => !b.disabled);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function bindDialog(overlay, cancelHandler) {
  overlay.addEventListener('keydown', (e) => {
    if (!overlay.classList.contains('open')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelHandler();
    } else if (e.key === 'Tab') {
      trapDialogFocus(overlay, e);
    }
  });
}

// --- Page action serialization ---------------------------------------------------

const pageActionButtons = [prevPageBtn, nextPageBtn, addPageBtn, deletePageBtn, pageMenuBtn];

function setPageControlsDisabled(disabled) {
  for (const button of pageActionButtons) {
    if (button) button.disabled = disabled;
  }
}

async function runPageAction(action) {
  if (!pageActionGuard.begin()) return;
  setPageControlsDisabled(true);
  try {
    await action();
  } finally {
    pageActionGuard.end();
    setPageControlsDisabled(false);
    updatePageControls();
  }
}

// --- Missing note / load failure state -----------------------------------------

// 便签数据不可用时的显式状态：隐藏编辑器与页脚（不显示假页码），提供
// 重试/关闭。文案不得暗示“已保存”——此时根本无从保存。
function showUnavailableState(reason) {
  document.body.classList.add('note-unavailable');
  if (memoStateMessage) {
    memoStateMessage.textContent = reason || '便签数据不可用：内容可能已被删除，或数据库暂时无法读取。';
  }
  if (memoState) memoState.hidden = false;
}

function hideUnavailableState() {
  document.body.classList.remove('note-unavailable');
  if (memoState) memoState.hidden = true;
}

// Initialize Note Data
async function initNote() {
  if (!noteId) return;

  let note = null;
  try {
    note = await window.memoAPI.getNoteData(noteId);
  } catch (e) {
    console.error('getNoteData failed:', e);
    showUnavailableState('加载便签数据失败：请重试或关闭窗口。');
    return;
  }
  if (!note) {
    showUnavailableState();
    return;
  }
  hideUnavailableState();

  // Apply visual settings
  isPinned = note.isPinned || false;
  isShaded = Boolean(note.isShaded);
  dockEdge = note.dockEdge === 'left' || note.dockEdge === 'right' ? note.dockEdge : null;
  isDockCollapsed = Boolean(dockEdge);

  // Set Theme, Skin & Opacity Preset
  applyTheme(note.color || 'white');
  applyOpacityPreset(note.opacityPreset || 'solid');
  applySkin(note.skin || 'receipt');
  applyDockClasses(dockEdge, isDockCollapsed);

  // Handle database migration for multi-page support with titles
  if (note.pages && Array.isArray(note.pages)) {
    notePages = note.pages.map(page => {
      if (typeof page === 'string') {
        return {
          title: extractTitleFromText(page),
          content: page
        };
      }
      return {
        title: page.title || '',
        content: page.content || ''
      };
    });
  } else {
    const rawContent = note.content || '';
    notePages = [{
      title: extractTitleFromText(rawContent),
      content: rawContent
    }];
  }
  notePages.forEach((page) => ensurePageUid(page));

  currentPageIndex = note.currentPageIndex !== undefined ? note.currentPageIndex : 0;
  if (currentPageIndex >= notePages.length) {
    currentPageIndex = 0;
  }

  // Load active page contents
  loadPageContent();

  // Set Pinned state
  pinBtn.classList.toggle('pinned', isPinned);
  pinBtn.setAttribute('aria-pressed', String(isPinned));
  if (luggageEyeletBtn) {
    luggageEyeletBtn.classList.toggle('pinned', isPinned);
    luggageEyeletBtn.setAttribute('aria-pressed', String(isPinned));
  }
  updatePinButtonLabel();

  applyShadedState(isShaded);

  // Focus editor if current page is empty and window is expanded (not shaded/dock-collapsed)
  if (!isShaded && !isDockCollapsed && notePages[currentPageIndex].content === '' && notePages[currentPageIndex].title === '') {
    switchToEditMode();
    memoTitleInput.focus();
  }
}

// Load content and update controls for the active page index
function loadPageContent() {
  memoTitleInput.value = notePages[currentPageIndex]?.title || '';
  memoTextarea.value = notePages[currentPageIndex]?.content || '';
  updatePageControls();
  switchToPreviewMode();
  updateShadeTitle();
  // If page is empty and expanded, go straight to edit mode so focus() lands on a visible field
  if (!isShaded && !isDockCollapsed && !memoTitleInput.value && !memoTextarea.value) {
    switchToEditMode();
  }
}

function updatePageControls() {
  const totalPages = notePages.length;
  const singlePage = totalPages <= 1;
  pageIndicator.textContent = `${currentPageIndex + 1} / ${totalPages}`;

  if (prevPageBtn) {
    prevPageBtn.hidden = singlePage;
    prevPageBtn.disabled = currentPageIndex <= 0;
  }
  if (nextPageBtn) {
    nextPageBtn.hidden = singlePage;
    nextPageBtn.disabled = currentPageIndex >= totalPages - 1;
  }
  if (deletePageBtn) {
    deletePageBtn.hidden = singlePage;
    deletePageBtn.disabled = singlePage;
  }
  updateAppearanceBadge();
}

// Apply theme class and highlight corresponding context submenu color dot
function applyTheme(colorName) {
  // Remove only theme-* classes to preserve future body classes
  [...document.body.classList]
    .filter(c => c.startsWith('theme-'))
    .forEach(c => document.body.classList.remove(c));
  document.body.classList.add(`theme-${colorName}`);

  // Highlight active swatch across both top popover and context menu
  getThemeSwatches().forEach(item => {
    const selected = item.getAttribute('data-color') === colorName;
    item.classList.toggle('active', selected);
    item.setAttribute('aria-checked', selected ? 'true' : 'false');
  });
}

function getOpacityButtons() {
  return opacitySegmented ? [...opacitySegmented.querySelectorAll('.segmented-btn')] : [];
}

const OPACITY_LABELS = {
  solid: '实纸',
  translucent: '轻透',
  frosted: '磨砂'
};

const SKIN_LABELS = {
  receipt: '小票',
  street: '磁带',
  luggage: '吊牌',
  retro: '像素'
};

function updateAppearanceBadge() {
  if (!opacityBadge) return;
  const opacityLabel = OPACITY_LABELS[currentOpacityPreset] || '实纸';
  const pageNum = String(currentPageIndex + 1).padStart(2, '0');
  const totalNum = String(Math.max(1, notePages.length)).padStart(2, '0');
  if (currentSkin === 'receipt') {
    opacityBadge.textContent = `NO.${pageNum} · ${opacityLabel}`;
  } else if (currentSkin === 'street') {
    opacityBadge.textContent = `SIDE ${pageNum}/${totalNum}`;
  } else if (currentSkin === 'luggage') {
    opacityBadge.textContent = `TAG ${pageNum}/${totalNum} · ${opacityLabel}`;
  } else if (currentSkin === 'retro') {
    opacityBadge.textContent = `MiaoMemo ${currentPageIndex + 1}/${Math.max(1, notePages.length)}`;
  } else {
    opacityBadge.textContent = `NO.${pageNum} · ${opacityLabel}`;
  }
}

function getSkinChoices() {
  return document.querySelectorAll('.skin-choice[data-skin]');
}

function updateSkinCelebration() {
  const isPreviewMode = memoTextarea && memoTextarea.style.display === 'none';
  const allTasksDone = lastTaskCounts.total > 0 && lastTaskCounts.done === lastTaskCounts.total;

  if (skinStampBadge) {
    if (isPreviewMode && allTasksDone && currentSkin !== 'retro') {
      if (currentSkin === 'receipt') {
        skinStampBadge.textContent = '完结 · MIAO';
      } else if (currentSkin === 'street') {
        skinStampBadge.textContent = '★ ALL CLEAR!';
      } else if (currentSkin === 'luggage') {
        skinStampBadge.textContent = '✓ CHECKED';
      }
      skinStampBadge.hidden = false;
    } else {
      skinStampBadge.hidden = true;
    }
  }

  if (retroCatStatus) {
    const isRinging = memoContainer && memoContainer.classList.contains('timer-ringing');
    if (isRinging) {
      retroCatStatus.textContent = '=^ÒωÓ^= !';
    } else if (allTasksDone) {
      retroCatStatus.textContent = '=^･ω･^= ♪';
    } else {
      retroCatStatus.textContent = '=^..^=';
    }
  }
}

function updatePinButtonLabel() {
  if (!pinBtn) return;
  if (currentSkin === 'street') {
    pinBtn.textContent = isPinned ? '★ PIN!' : 'PIN';
  } else if (currentSkin === 'retro') {
    pinBtn.textContent = isPinned ? '■' : '□';
  } else {
    pinBtn.textContent = isPinned ? 'PINNED' : 'PIN';
  }
}

function applySkin(skinName) {
  const normalized = NoteUtilsGlobal && typeof NoteUtilsGlobal.normalizeSkin === 'function'
    ? NoteUtilsGlobal.normalizeSkin(skinName)
    : (['receipt', 'street', 'luggage', 'retro'].includes(skinName) ? skinName : 'receipt');

  currentSkin = normalized;
  [...document.body.classList]
    .filter(c => c.startsWith('skin-'))
    .forEach(c => document.body.classList.remove(c));
  document.body.classList.add(`skin-${normalized}`);

  getSkinChoices().forEach(btn => {
    const selected = btn.getAttribute('data-skin') === normalized;
    btn.classList.toggle('active', selected);
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
  });

  updateAppearanceBadge();
  updateSkinCelebration();
  updatePinButtonLabel();
}

function applyOpacityPreset(preset) {
  const normalized = NoteUtilsGlobal && typeof NoteUtilsGlobal.normalizeOpacityPreset === 'function'
    ? NoteUtilsGlobal.normalizeOpacityPreset(preset)
    : (['solid', 'translucent', 'frosted'].includes(preset) ? preset : 'solid');

  currentOpacityPreset = normalized;
  [...document.body.classList]
    .filter(c => c.startsWith('opacity-'))
    .forEach(c => document.body.classList.remove(c));
  document.body.classList.add(`opacity-${normalized}`);

  updateAppearanceBadge();

  getOpacityButtons().forEach(btn => {
    const selected = btn.getAttribute('data-opacity') === normalized;
    btn.classList.toggle('active', selected);
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
  });
}

// Auto-save to the Rust backend on every edit. The backend coalesces disk writes;
// keeping the IPC write immediate removes the old 400ms close/quit data-loss window.
function triggerAutoSave() {
  syncCurrentPage();
  void safeUpdateNote({
    pages: notePages,
    currentPageIndex: currentPageIndex
  });
}

function createNewNoteWindow() {
  try {
    const p = window.memoAPI.createNote();
    if (p && typeof p.catch === 'function') {
      p.catch(e => console.error('createNote failed:', e));
    }
  } catch (e) {
    console.error('createNote failed:', e);
  }
}

// Title input listener to trigger auto save
memoTitleInput.addEventListener('input', () => {
  triggerAutoSave();
  updateShadeTitle();
});

// Enter in title jumps straight into the body editor
memoTitleInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    switchToEditMode();
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    memoTitleInput.blur();
    switchToPreviewMode();
  }
});

// Text Area inputs
memoTextarea.addEventListener('input', () => {
  triggerAutoSave();
  updateTaskProgress(memoTextarea.value);
  updateShadeTitle();
  reconcileActivePageTimers();
});

function updateShadeTitle() {
  if (!shadeTitleEl) return;
  const activePage = {
    title: memoTitleInput.value,
    content: memoTextarea.value
  };
  const info = NoteUtilsGlobal && typeof NoteUtilsGlobal.formatShadeTitle === 'function'
    ? NoteUtilsGlobal.formatShadeTitle(activePage)
    : {
        title: (activePage.title || '').trim() || extractTitleFromText(activePage.content) || '无标题便签',
        done: 0,
        total: 0,
        label: ''
      };

  shadeTitleEl.textContent = '';
  const textSpan = document.createElement('span');
  textSpan.className = 'shade-title-text';
  textSpan.setAttribute('data-tauri-drag-region', '');
  textSpan.textContent = info.title;
  shadeTitleEl.appendChild(textSpan);

  if (info.total > 0) {
    const badge = document.createElement('span');
    badge.className = 'shade-title-badge' + (info.done === info.total ? ' all-done' : '');
    badge.setAttribute('data-tauri-drag-region', '');
    badge.textContent = `${info.done}/${info.total}`;
    shadeTitleEl.appendChild(badge);
  }
  shadeTitleEl.title = info.label || info.title;
  if (edgeEarTitle) {
    edgeEarTitle.textContent = info.title;
  }
  if (edgeEarProgress) {
    if (info.total > 0) {
      edgeEarProgress.hidden = false;
      edgeEarProgress.textContent = `${info.done}/${info.total}`;
    } else {
      edgeEarProgress.hidden = true;
    }
  }
}

function applyShadedState(shaded) {
  document.body.classList.toggle('note-shaded', Boolean(shaded));
  updateShadeTitle();
}

async function setNoteShaded(nextShaded) {
  const target = Boolean(nextShaded);
  if (document.body.classList.contains('note-unavailable')) return;
  if (shadeActionInFlight || target === isShaded) return;
  shadeActionInFlight = true;
  try {
    if (target) {
      hideContextMenu();
      hidePagesMenu();
      hideSwatchPopover();
      if (document.activeElement === memoTextarea || document.activeElement === memoTitleInput) {
        document.activeElement.blur();
      }
      switchToPreviewMode();
      await flushPendingSave();
    }

    const previous = isShaded;
    isShaded = target;
    applyShadedState(isShaded);
    const ok = await window.memoAPI.setNoteShaded(noteId, isShaded);
    if (ok === false) {
      isShaded = previous;
      applyShadedState(previous);
    }
  } catch (e) {
    console.error('setNoteShaded failed:', e);
  } finally {
    shadeActionInFlight = false;
  }
}

function toggleNoteShaded() {
  return setNoteShaded(!isShaded);
}

if (memoHeader) {
  memoHeader.addEventListener('dblclick', (e) => {
    if (document.body.classList.contains('note-unavailable')) return;
    if (e.target.closest('button, .swatch-popover')) return;
    void toggleNoteShaded();
  });
}

function updateTaskProgress(text) {
  const { done, total } = NoteUtilsGlobal && typeof NoteUtilsGlobal.countTaskProgress === 'function'
    ? NoteUtilsGlobal.countTaskProgress(text)
    : { done: 0, total: 0 };
  lastTaskCounts = { done, total };
  if (edgeEarProgress) {
    if (total > 0) {
      edgeEarProgress.hidden = false;
      edgeEarProgress.textContent = `${done}/${total}`;
    } else {
      edgeEarProgress.hidden = true;
    }
  }
  if (!taskPieProgress) {
    updateSkinCelebration();
    return;
  }
  if (total === 0) {
    taskPieProgress.hidden = true;
    taskPieProgress.classList.remove('all-done');
    updateSkinCelebration();
    return;
  }
  const metrics = NoteUtilsGlobal && typeof NoteUtilsGlobal.computeTaskRingMetrics === 'function'
    ? NoteUtilsGlobal.computeTaskRingMetrics(done, total, 5.5)
    : {
        circumference: 2 * Math.PI * 5.5,
        dashOffset: (2 * Math.PI * 5.5) * (1 - done / total),
        allDone: done === total
      };
  taskPieProgress.hidden = false;
  taskPieProgress.classList.toggle('all-done', metrics.allDone);
  if (taskPieText) {
    taskPieText.textContent = `${done}/${total}`;
  }
  if (taskPieArc) {
    taskPieArc.setAttribute('stroke-dasharray', metrics.circumference.toFixed(3));
    taskPieArc.setAttribute('stroke-dashoffset', metrics.dashOffset.toFixed(3));
  }
  updateSkinCelebration();
}

// Switch to preview mode when textarea loses focus
memoTextarea.addEventListener('blur', () => {
  // Use timeout to allow action buttons or checkbox click handler to run first
  setTimeout(() => {
    // If the active element is still something that shouldn't trigger preview, skip
    if (document.activeElement === memoTextarea || document.activeElement === memoTitleInput) return;
    switchToPreviewMode();
  }, 180);
});

// Timer state map keyed by `${pageUid}:${spec}#${nth}`
const timerStore = new Map();

function formatTimerPillLabel(entry) {
  const fmt = NoteUtilsGlobal && typeof NoteUtilsGlobal.formatTimerSeconds === 'function'
    ? NoteUtilsGlobal.formatTimerSeconds
    : (sec) => {
        const safe = Math.max(0, Math.floor(sec || 0));
        const m = Math.floor(safe / 60);
        const s = safe % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      };
  if (entry.state === 'due') {
    return '🔔 到点';
  }
  if (entry.state === 'paused') {
    return `⏸ ${fmt(entry.remainingSec)}`;
  }
  return fmt(entry.remainingSec);
}

function updateTimerPillDom(pill, entry) {
  if (!pill || !entry) return;
  if (pill.getAttribute('data-state') !== entry.state) {
    pill.setAttribute('data-state', entry.state);
  }
  const labelEl = pill.querySelector('.timer-label');
  const nextLabel = formatTimerPillLabel(entry);
  if (labelEl && labelEl.textContent !== nextLabel) {
    labelEl.textContent = nextLabel;
  }
}

function getDueTimerSpecs() {
  const dueSpecs = [];
  for (const entry of timerStore.values()) {
    if (entry.state === 'due') {
      dueSpecs.push(entry.spec);
    }
  }
  return dueSpecs;
}

function updateLiveBanner() {
  if (!liveBanner) return;
  const dueSpecs = getDueTimerSpecs();
  liveBanner.classList.remove('mode-collector', 'mode-timer');

  if (dueSpecs.length > 0) {
    liveBanner.hidden = false;
    liveBanner.classList.add('mode-timer');
    if (liveBannerText) {
      liveBannerText.textContent = dueSpecs.length === 1
        ? `@${dueSpecs[0]} 倒计时已到点`
        : `${dueSpecs.length} 项倒计时已到点`;
    }
    if (liveBannerBtn) liveBannerBtn.textContent = '知道了';
    return;
  }

  if (collectorEnabled) {
    liveBanner.hidden = false;
    liveBanner.classList.add('mode-collector');
    if (liveBannerText) {
      liveBannerText.textContent = `剪贴板收集中 · 已捕获 ${collectedCount} 条`;
    }
    if (liveBannerBtn) liveBannerBtn.textContent = '停止';
    return;
  }

  liveBanner.hidden = true;
}

function updateTimerRingingState() {
  if (!memoContainer) return;
  let anyDue = false;
  let anyRunning = false;
  for (const entry of timerStore.values()) {
    if (entry.state === 'due') {
      anyDue = true;
    } else if (entry.state === 'running') {
      anyRunning = true;
    }
  }
  memoContainer.classList.toggle('timer-ringing', anyDue);
  if (edgeEarDot) {
    edgeEarDot.classList.toggle('ringing', anyDue);
  }
  if (edgeEarTimer) {
    edgeEarTimer.hidden = !(anyDue || anyRunning);
  }
  updateLiveBanner();
  updateSkinCelebration();
}

function clearPageTimers(pageUid) {
  if (!pageUid) return;
  const prefix = `${pageUid}:`;
  for (const key of [...timerStore.keys()]) {
    if (key.startsWith(prefix)) {
      timerStore.delete(key);
    }
  }
}

function reconcileActivePageTimers() {
  const pageUid = getActivePageUid();
  if (NoteUtilsGlobal && typeof NoteUtilsGlobal.reconcilePageTimerMap === 'function') {
    NoteUtilsGlobal.reconcilePageTimerMap(timerStore, pageUid, memoTextarea.value, Date.now());
  }
  updateTimerRingingState();
}

// Render Preview function
function renderPreview() {
  const text = memoTextarea.value;
  const pageUid = getActivePageUid();
  const nowMs = Date.now();
  updateTaskProgress(text);

  if (NoteUtilsGlobal && typeof NoteUtilsGlobal.reconcilePageTimerMap === 'function') {
    NoteUtilsGlobal.reconcilePageTimerMap(timerStore, pageUid, text, nowMs);
  }
  if (NoteUtilsGlobal && typeof NoteUtilsGlobal.tickRunningTimers === 'function') {
    NoteUtilsGlobal.tickRunningTimers(timerStore, nowMs);
  }

  if (!text.trim()) {
    clearPageTimers(pageUid);
    updateTimerRingingState();
    memoPreview.innerHTML = `<div class="preview-empty" data-line-index="0">在此输入便签内容…（点击编辑）</div>`;
    return;
  }

  const lines = text.split('\n');
  // 复选框指纹表：行号 -> {line, nth, total}，点击时用于校验/回找源行。
  // total 必须是“相同规范化行的最终总数”，因此先全量统计再渲染。
  const fingerprints = {};
  const checklistTotals = new Map();
  const checklistSeen = new Map();
  const timerSpecSeen = new Map();
  for (const line of lines) {
    if (/^\s*-\s*\[[ xX]\]/.test(line)) {
      const key = line.trim();
      checklistTotals.set(key, (checklistTotals.get(key) || 0) + 1);
    }
  }

  const makeInlineOpts = (lineIndex, isDoneTask = false) => ({
    lineIndex,
    renderTimer: (spec, parsed) => {
      const canonicalSpec = parsed && parsed.spec ? parsed.spec : spec;
      const nth = timerSpecSeen.get(canonicalSpec) || 0;
      timerSpecSeen.set(canonicalSpec, nth + 1);
      const storeKey = `${pageUid}:${canonicalSpec}#${nth}`;
      let entry = timerStore.get(storeKey);
      if (!entry && NoteUtilsGlobal && typeof NoteUtilsGlobal.createTimerEntry === 'function') {
        entry = NoteUtilsGlobal.createTimerEntry(canonicalSpec, parsed, nowMs, isDoneTask);
        timerStore.set(storeKey, entry);
      }
      return {
        key: storeKey,
        state: entry ? entry.state : 'running',
        label: entry ? formatTimerPillLabel(entry) : spec
      };
    }
  });

  const rendered = lines.map((line, index) => {
    const flashClass = index === lastFlashedLine ? ' clipped-flash' : '';
    // Match checklist: optional whitespace + "- [ ]" or "- [x]" + text
    const checkMatch = line.match(/^(\s*-\s*)\[([ xX])\]\s*(.*)$/);
    if (checkMatch) {
      const isChecked = checkMatch[2].toLowerCase() === 'x';
      const content = checkMatch[3];
      const key = line.trim();
      const nth = checklistSeen.get(key) || 0;
      checklistSeen.set(key, nth + 1);
      fingerprints[index] = JSON.stringify({ line: key, nth, total: checklistTotals.get(key) });
      // 与无序列表共用“2 空格 = 1 层”的缩进映射（最多 3 层）；子任务带左侧导轨
      const leadingSpaces = checkMatch[1].replace(/\t/g, '  ').length;
      const level = Math.min(Math.floor(leadingSpaces / 2) + 1, 3);
      const indentStyle = level > 1
        ? ` style="margin-left: ${(level - 1) * 16 - 8}px; padding-left: 10px;"`
        : '';
      return `<div class="preview-line checklist-item${isChecked ? ' is-checked' : ''}${flashClass}" data-level="${level}" data-line-index="${index}"${indentStyle}>
        <span class="preview-checkbox${isChecked ? ' checked' : ''}" data-line-index="${index}" tabindex="0" role="checkbox" aria-checked="${isChecked}" aria-label="任务复选框第 ${index + 1} 行"></span>
        <span class="item-text">${renderInlineMarkdown(content, makeInlineOpts(index, isChecked))}</span>
      </div>`;
    }

    // Horizontal rule
    if (/^\s*---+\s*$/.test(line)) {
      return `<hr class="preview-hr" data-line-index="${index}">`;
    }

    // Blockquote
    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      return `<div class="preview-line preview-quote${flashClass}" data-line-index="${index}">${renderInlineMarkdown(quoteMatch[1], makeInlineOpts(index)) || '&nbsp;'}</div>`;
    }

    // Unordered list (multi-level: -, *, + with indentation)
    const ulMatch = line.match(/^(\s*)([-*+])(\s+)(.*)$/);
    if (ulMatch) {
      const leadingSpaces = ulMatch[1].replace(/\t/g, '  ').length;
      const level = Math.min(Math.floor(leadingSpaces / 2) + 1, 3);
      const content = ulMatch[4];
      return `<div class="preview-line unordered-list-item${flashClass}" data-level="${level}" data-line-index="${index}" style="padding-left: ${(level - 1) * 18}px;">
        <span class="list-bullet" aria-hidden="true"></span>
        <span class="item-text">${renderInlineMarkdown(content, makeInlineOpts(index))}</span>
      </div>`;
    }

    // Headers
    if (line.startsWith('# ')) {
      return `<h1 class="preview-line preview-h1${flashClass}" data-line-index="${index}">${renderInlineMarkdown(line.substring(2), makeInlineOpts(index))}</h1>`;
    }
    if (line.startsWith('## ')) {
      return `<h2 class="preview-line preview-h2${flashClass}" data-line-index="${index}">${renderInlineMarkdown(line.substring(3), makeInlineOpts(index))}</h2>`;
    }

    // Blank line spacer
    if (!line.trim()) {
      return `<div class="preview-gap" data-line-index="${index}"></div>`;
    }

    // Default plain line
    return `<div class="preview-line${flashClass}" data-line-index="${index}">${renderInlineMarkdown(line, makeInlineOpts(index))}</div>`;
  });

  memoPreview.innerHTML = rendered.join('');
  updateTimerRingingState();

  // innerHTML 拼接路径不做属性转义，指纹经 setAttribute 写入以避免转义分歧。
  memoPreview.querySelectorAll('.preview-checkbox').forEach((checkbox) => {
    const fp = fingerprints[checkbox.getAttribute('data-line-index')];
    if (fp) checkbox.setAttribute('data-fingerprint', fp);
  });
}

// 行内 Markdown（粗体/斜体/代码胶囊/短链/倒计时）由 NoteUtils 处理；
// renderer 只保留 HTML 转义降级路径。
function renderInlineMarkdown(text, options) {
  if (NoteUtilsGlobal && typeof NoteUtilsGlobal.parseMarkdownInline === 'function') {
    return NoteUtilsGlobal.parseMarkdownInline(text, options);
  }
  return escapeHtml(text);
}

// 全局唯一 1 秒心跳：跨页/编辑态均按真实墙钟推进计时器，仅在当前页预览可见时刷新胶囊 DOM
setInterval(() => {
  if (document.body.classList.contains('note-unavailable')) return;
  if (!NoteUtilsGlobal || typeof NoteUtilsGlobal.tickRunningTimers !== 'function') return;

  const { changed, newlyDue } = NoteUtilsGlobal.tickRunningTimers(timerStore, Date.now());
  if (!changed) return;

  if (memoTextarea.style.display === 'none') {
    memoPreview.querySelectorAll('.p-timer-pill').forEach((pill) => {
      const domKey = pill.getAttribute('data-timer-key');
      const entry = domKey ? timerStore.get(domKey) : null;
      if (entry) updateTimerPillDom(pill, entry);
    });
  }

  updateTimerRingingState();

  for (const item of newlyDue) {
    const dueEntry = item.entry;
    showToast(`🔔 @${dueEntry.spec} 倒计时到点`);
    if (typeof window.memoAPI.notifyTimerDue === 'function') {
      void window.memoAPI.notifyTimerDue(noteId, `@${dueEntry.spec}`).catch((err) => {
        console.error('notifyTimerDue failed:', err);
      });
    }
  }
}, 1000);

function escapeHtml(unsafe) {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Switch between preview and edit mode (optionally focusing a specific line)
function switchToEditMode(targetLineIndex = -1) {
  memoPreview.style.display = 'none';
  memoTextarea.style.display = 'block';
  memoTextarea.focus();
  if (Number.isInteger(targetLineIndex) && targetLineIndex >= 0) {
    const lines = memoTextarea.value.split('\n');
    const clamped = Math.min(targetLineIndex, Math.max(0, lines.length - 1));
    let offset = 0;
    for (let i = 0; i < clamped; i += 1) {
      offset += lines[i].length + 1;
    }
    const lineEnd = offset + (lines[clamped] ? lines[clamped].length : 0);
    memoTextarea.setSelectionRange(lineEnd, lineEnd);
  }
  updateSkinCelebration();
}

function switchToPreviewMode() {
  renderPreview();
  memoTextarea.style.display = 'none';
  memoPreview.style.display = 'block';
  updateSkinCelebration();
}

async function copyCodeChip(codeChip) {
  const text = codeChip.getAttribute('data-copy') || '';
  const ok = await copyTextToClipboard(text);
  if (!ok) {
    showToast('复制失败');
    return;
  }
  codeChip.classList.add('copied');
  const glyph = codeChip.querySelector('.copy-glyph');
  if (glyph) glyph.textContent = '✓';
  if (codeChip._copyTimer) clearTimeout(codeChip._copyTimer);
  codeChip._copyTimer = setTimeout(() => {
    codeChip.classList.remove('copied');
    if (glyph) glyph.textContent = '⧉';
    codeChip._copyTimer = null;
  }, 1200);
  const previewText = text.length > 24 ? `${text.slice(0, 24)}…` : text;
  showToast(`已复制：${previewText}`);
}

function resetTimerState(entry, nowMs = Date.now()) {
  if (NoteUtilsGlobal && typeof NoteUtilsGlobal.resetTimerEntry === 'function') {
    NoteUtilsGlobal.resetTimerEntry(entry, nowMs);
  }
}

function handleTimerPillClick(timerPill) {
  if (timerPill.closest('.checklist-item.is-checked')) return;
  const domKey = timerPill.getAttribute('data-timer-key');
  const entry = domKey ? timerStore.get(domKey) : null;
  if (!entry) return;
  const nowMs = Date.now();

  if (entry.state === 'due') {
    resetTimerState(entry, nowMs);
    showToast('已确认提醒并重置计时器');
  } else if (entry.state === 'running') {
    if (NoteUtilsGlobal && typeof NoteUtilsGlobal.pauseTimerEntry === 'function') {
      NoteUtilsGlobal.pauseTimerEntry(entry, nowMs, false);
    }
  } else if (NoteUtilsGlobal && typeof NoteUtilsGlobal.resumeTimerEntry === 'function') {
    NoteUtilsGlobal.resumeTimerEntry(entry, nowMs);
  }
  updateTimerPillDom(timerPill, entry);
  updateTimerRingingState();
}

function handleTimerPillDblClick(timerPill) {
  if (timerPill.closest('.checklist-item.is-checked')) return;
  const domKey = timerPill.getAttribute('data-timer-key');
  const entry = domKey ? timerStore.get(domKey) : null;
  if (!entry) return;

  resetTimerState(entry, Date.now());
  updateTimerPillDom(timerPill, entry);
  updateTimerRingingState();
  showToast(`已重置 @${entry.spec}`);
}

// Click listener on Preview container
memoPreview.addEventListener('click', (e) => {
  // #2 Code / command one-click copy chip (never switches to edit mode)
  const codeChip = e.target.closest('.p-code-chip');
  if (codeChip) {
    e.preventDefault();
    e.stopPropagation();
    void copyCodeChip(codeChip);
    return;
  }

  // #1 Inline timer pill toggle / acknowledge
  const timerPill = e.target.closest('.p-timer-pill');
  if (timerPill) {
    e.preventDefault();
    e.stopPropagation();
    handleTimerPillClick(timerPill);
    return;
  }

  // If clicked on checkbox, toggle checkbox state
  const checkbox = e.target.closest('.preview-checkbox');
  if (checkbox) {
    e.stopPropagation();
    toggleFromPreviewCheckbox(checkbox);
    return;
  }

  const hasSelection = (window.getSelection()?.toString().trim().length || 0) > 0;

  // If clicked on external link, open safely without switching to edit mode
  const link = e.target.closest('.preview-link');
  if (link) {
    e.preventDefault();
    e.stopPropagation();
    if (hasSelection) return;
    openExternalLink(link);
    return;
  }

  // Keep user text selection for Ctrl+C instead of switching to edit mode
  if (hasSelection) {
    return;
  }

  // Otherwise, switch to edit mode at the clicked line
  const lineEl = e.target.closest('[data-line-index]');
  const lineIdx = lineEl ? parseInt(lineEl.getAttribute('data-line-index'), 10) : -1;
  switchToEditMode(Number.isNaN(lineIdx) ? -1 : lineIdx);
});

memoPreview.addEventListener('dblclick', (e) => {
  const timerPill = e.target.closest('.p-timer-pill');
  if (timerPill) {
    e.preventDefault();
    e.stopPropagation();
    handleTimerPillDblClick(timerPill);
  }
});

// #4 Right-click on link pill copies full URL directly without opening context menu
memoPreview.addEventListener('contextmenu', async (e) => {
  const link = e.target.closest('.p-link-pill');
  if (!link) return;
  e.preventDefault();
  e.stopPropagation();
  const url = link.getAttribute('data-url') || link.getAttribute('data-href') || link.getAttribute('href') || '';
  if (!url) return;
  const ok = await copyTextToClipboard(url);
  showToast(ok ? '已复制完整链接' : '复制失败');
});

// Keyboard support for preview chips, timers, checkboxes, and links
memoPreview.addEventListener('keydown', (e) => {
  const codeChip = e.target.closest ? e.target.closest('.p-code-chip') : null;
  if (codeChip && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    e.stopPropagation();
    void copyCodeChip(codeChip);
    return;
  }
  const timerPill = e.target.closest ? e.target.closest('.p-timer-pill') : null;
  if (timerPill && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    e.stopPropagation();
    handleTimerPillClick(timerPill);
    return;
  }
  const checkbox = e.target.closest ? e.target.closest('.preview-checkbox') : null;
  if (checkbox && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    toggleFromPreviewCheckbox(checkbox);
    return;
  }
  const link = e.target.closest ? e.target.closest('.preview-link') : null;
  if (link && e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    openExternalLink(link);
  }
});

async function openExternalLink(link) {
  const href = link.getAttribute('data-url') || link.getAttribute('data-href') || link.getAttribute('href') || '';
  if (!href) return;
  try {
    await window.memoAPI.openExternalUrl(href);
  } catch (e) {
    console.error('openExternalUrl failed:', e);
    showToast('无法打开外部链接');
  }
}

function toggleFromPreviewCheckbox(checkbox) {
  const lineIndex = parseInt(checkbox.getAttribute('data-line-index'), 10);
  const fingerprint = checkbox.getAttribute('data-fingerprint') || '';
  toggleCheckboxInSource(Number.isNaN(lineIndex) ? -1 : lineIndex, fingerprint);
}

const CHECKBOX_LINE_RE = /^\s*-\s*\[[ xX]\]/;

// 用指纹（规范化行文本 + 出现序号 + 总数）在当前文本中定位要翻转的行。
// 渲染时记录的行号可能已过期：只有映射仍然可信时才翻转，否则重建预览，
// 绝不猜测另一行（避免点 A 行却翻转了 B 行）。
function resolveCheckboxTarget(lineIndex, fingerprint) {
  const lines = memoTextarea.value.split('\n');
  let fp = null;
  try {
    fp = JSON.parse(fingerprint);
  } catch {
    fp = null;
  }
  if (!fp || typeof fp.line !== 'string') return null;
  const nth = Number.isInteger(fp.nth) ? fp.nth : 0;
  const total = Number.isInteger(fp.total) ? fp.total : 1;

  const candidates = [];
  lines.forEach((raw, idx) => {
    if (raw.trim() === fp.line && CHECKBOX_LINE_RE.test(raw)) candidates.push(idx);
  });

  // 快路径：存储的行号仍然持有同一条清单行（且其出现序号未变）。
  if (candidates.includes(lineIndex) && candidates.indexOf(lineIndex) === nth) {
    return { lines, target: lineIndex };
  }
  // 回退：相同清单行的数量与渲染时一致时，按出现序号回找。
  if (candidates.length === total && nth < candidates.length) {
    return { lines, target: candidates[nth] };
  }
  return null;
}

function toggleCheckboxInSource(lineIndex, fingerprint) {
  const resolved = resolveCheckboxTarget(lineIndex, fingerprint);
  if (!resolved) {
    // 行号/指纹失效（文本在渲染后被程序改动）：重建映射，等待下一次点击。
    renderPreview();
    return;
  }

  const { lines, target } = resolved;
  const match = lines[target].match(/^(\s*-\s*)(\[[ xX]\])(\s*)(.*)$/);
  if (!match) return;
  // 注意：match[2] 含方括号（`[x]`/`[ ]`），比较必须带括号；编辑态路径取的是
  // 括号内字符，两处不要混淆（2026-10 回归：漏掉括号导致永远写入 [x]）。
  const isChecked = match[2].toLowerCase() === '[x]';
  lines[target] = `${match[1]}[${isChecked ? ' ' : 'x'}]${match[3]}${match[4]}`;
  memoTextarea.value = lines.join('\n');

  // Save and update UI
  triggerAutoSave();
  renderPreview();
}

// Click to toggle interactive markdown checkboxes (- [ ] / - [x])
memoTextarea.addEventListener('click', (e) => {
  const textarea = e.target;
  const pos = textarea.selectionStart;
  const val = textarea.value;

  // Find start and end of the clicked line
  const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
  const lineEnd = val.indexOf('\n', pos);
  const actualEnd = lineEnd === -1 ? val.length : lineEnd;
  const currentLine = val.substring(lineStart, actualEnd);

  // Match checkbox pattern at the beginning of the line: optional whitespace + "- [ ]" or "- [x]"
  const match = currentLine.match(/^(\s*-\s*\[[ xX]\]\s*)/);
  if (match) {
    // Locate the brackets in the current line
    const braceStart = currentLine.indexOf('[');
    const braceEnd = currentLine.indexOf(']');

    // Check if user clicked within the brackets [ ] or [x]
    const clickOffset = pos - lineStart;
    if (clickOffset >= braceStart && clickOffset <= braceEnd + 1) {
      const isChecked = currentLine.charAt(braceStart + 1).toLowerCase() === 'x';
      const newStatus = isChecked ? ' ' : 'x';

      const checkboxContentIndex = lineStart + braceStart + 1;
      const newVal = val.substring(0, checkboxContentIndex) + newStatus + val.substring(checkboxContentIndex + 1);

      textarea.value = newVal;
      textarea.selectionStart = textarea.selectionEnd = pos; // Restore cursor position

      triggerAutoSave();
    }
  }
});

// Pinned State Toggle
pinBtn.addEventListener('click', async () => {
  isPinned = !isPinned;
  pinBtn.classList.toggle('pinned', isPinned);
  pinBtn.setAttribute('aria-pressed', String(isPinned));
  if (luggageEyeletBtn) {
    luggageEyeletBtn.classList.toggle('pinned', isPinned);
    luggageEyeletBtn.setAttribute('aria-pressed', String(isPinned));
  }
  updatePinButtonLabel();
  await safeUpdateNote({ isPinned });
});

if (luggageEyeletBtn) {
  luggageEyeletBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    pinBtn.click();
  });
}

// --- Menus: context menu, theme submenu, page-jump menu -----------------------

let contextMenuTrigger = null;
let pagesMenuTrigger = null;
let swatchPopoverTrigger = null;

function menuFocusableItems(container) {
  return [...container.querySelectorAll('[role="menuitem"],[role="menuitemradio"]')]
    .filter((el) => el.offsetParent !== null);
}

function focusMenuItemAt(items, index) {
  const i = (index % items.length + items.length) % items.length;
  items[i].focus();
}

function hideSwatchPopover(restoreFocus = false) {
  if (!swatchPopover) return;
  swatchPopover.classList.remove('open');
  if (colorTriggerBtn) colorTriggerBtn.setAttribute('aria-expanded', 'false');
  if (restoreFocus && swatchPopoverTrigger && typeof swatchPopoverTrigger.focus === 'function') {
    swatchPopoverTrigger.focus();
  }
  swatchPopoverTrigger = null;
}

function toggleSwatchPopover(e, viaKeyboard = false) {
  if (e) e.stopPropagation();
  if (!swatchPopover) return;
  if (swatchPopover.classList.contains('open')) {
    hideSwatchPopover();
    return;
  }
  hideContextMenu();
  hidePagesMenu();
  swatchPopover.classList.add('open');
  if (colorTriggerBtn) colorTriggerBtn.setAttribute('aria-expanded', 'true');
  swatchPopoverTrigger = colorTriggerBtn;
  if (viaKeyboard) {
    const active = swatchPopover.querySelector('.theme-swatch.active') || swatchPopover.querySelector('.theme-swatch');
    if (active) active.focus();
  }
}

if (colorTriggerBtn) {
  colorTriggerBtn.addEventListener('click', (e) => toggleSwatchPopover(e, e.detail === 0));
}

if (swatchPopover) {
  swatchPopover.addEventListener('keydown', (e) => {
    if (!swatchPopover.classList.contains('open')) return;
    const items = menuFocusableItems(swatchPopover);
    if (!items.length) return;
    const activeIndex = items.indexOf(document.activeElement);
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        e.preventDefault();
        focusMenuItemAt(items, activeIndex < 0 ? 0 : activeIndex + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        e.preventDefault();
        focusMenuItemAt(items, activeIndex < 0 ? items.length - 1 : activeIndex - 1);
        break;
      case 'Home':
        e.preventDefault();
        items[0].focus();
        break;
      case 'End':
        e.preventDefault();
        items[items.length - 1].focus();
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (items[activeIndex]) items[activeIndex].click();
        break;
      case 'Escape':
        e.preventDefault();
        hideSwatchPopover(true);
        break;
    }
  });
}

function hideContextMenu(restoreFocus = false) {
  contextMenu.style.display = 'none';
  if (restoreFocus && contextMenuTrigger && typeof contextMenuTrigger.focus === 'function') {
    contextMenuTrigger.focus();
  }
  contextMenuTrigger = null;
}

function hidePagesMenu(restoreFocus = false) {
  cancelPagesDrag();
  pagesMenu.style.display = 'none';
  pageMenuBtn.setAttribute('aria-expanded', 'false');
  if (restoreFocus && pagesMenuTrigger && typeof pagesMenuTrigger.focus === 'function') {
    pagesMenuTrigger.focus();
  }
  pagesMenuTrigger = null;
}

let toastTimer = null;
let toastHideTimer = null;
let toastExpireCallback = null;

function clearToastTimers() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }
}

function hideToast(triggerExpire = false) {
  clearToastTimers();
  const onExpire = toastExpireCallback;
  toastExpireCallback = null;
  if (triggerExpire && typeof onExpire === 'function') {
    onExpire();
  }
  if (!memoToast) return;
  memoToast.classList.remove('visible');
  toastHideTimer = setTimeout(() => {
    memoToast.hidden = true;
    memoToast.textContent = '';
    toastHideTimer = null;
  }, 180);
}

function showToast(message, optionsOrDuration = 1800) {
  if (!memoToast) return;
  const opts = typeof optionsOrDuration === 'number'
    ? { durationMs: optionsOrDuration }
    : (optionsOrDuration || {});
  const durationMs = typeof opts.durationMs === 'number' ? opts.durationMs : 1800;

  clearToastTimers();
  if (typeof toastExpireCallback === 'function') {
    const prevExpire = toastExpireCallback;
    toastExpireCallback = null;
    prevExpire();
  }

  memoToast.textContent = '';
  const textEl = document.createElement('span');
  textEl.className = 'memo-toast-text';
  textEl.textContent = message;
  memoToast.appendChild(textEl);

  if (opts.actionLabel && typeof opts.onAction === 'function') {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'memo-toast-btn';
    actionBtn.textContent = opts.actionLabel;
    actionBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void opts.onAction();
    });
    memoToast.appendChild(actionBtn);
  }

  toastExpireCallback = typeof opts.onExpire === 'function' ? opts.onExpire : null;
  memoToast.hidden = false;
  // Trigger reflow so repeated toasts animate cleanly
  void memoToast.offsetWidth;
  memoToast.classList.add('visible');
  toastTimer = setTimeout(() => {
    hideToast(true);
  }, durationMs);
}

async function copyTextToClipboard(text) {
  if (text && typeof window.memoAPI.ignoreNextClipboardText === 'function') {
    try {
      await window.memoAPI.ignoreNextClipboardText(String(text));
    } catch {
      // Non-fatal: clipboard write still proceeds
    }
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below
    }
  }
  const helper = document.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.style.position = 'fixed';
  helper.style.left = '-9999px';
  helper.style.opacity = '0';
  document.body.appendChild(helper);
  helper.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(helper);
  return ok;
}

function updateClearDoneMenuState() {
  if (!menuClearDone) return;
  const hasCompleted = /^\s*-\s*\[[xX]\]/m.test(memoTextarea.value);
  menuClearDone.setAttribute('aria-disabled', hasCompleted ? 'false' : 'true');
}

function updateDetachPageMenuState() {
  if (!menuDetachPage) return;
  menuDetachPage.hidden = notePages.length <= 1;
}

function openContextMenu(x, y, viaKeyboard = false) {
  hidePagesMenu();
  hideSwatchPopover();
  updateClearDoneMenuState();
  updateDetachPageMenuState();
  contextMenu.style.display = 'block';
  contextMenu.style.left = '0px';
  contextMenu.style.top = '0px';

  const menuRect = contextMenu.getBoundingClientRect();
  const menuW = menuRect.width;
  const menuH = menuRect.height;

  const left = Math.max(4, Math.min(x, window.innerWidth - menuW - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - menuH - 4));
  contextMenu.style.left = `${left}px`;
  contextMenu.style.top = `${top}px`;

  contextMenuTrigger = viaKeyboard ? document.activeElement : null;
  if (viaKeyboard) {
    const first = contextMenu.querySelector('.menu-item');
    if (first) first.focus();
  }
}

function isAnyDialogOpen() {
  return [noteDeleteOverlay].some((overlay) => overlay && overlay.classList.contains('open'));
}

// Don't show context menu over header/footer buttons, menus, banners, or dialogs
function contextMenuSuppressed(target) {
  return !!target.closest('.header-actions') || !!target.closest('.color-trigger')
    || !!target.closest('.luggage-eyelet')
    || !!target.closest('.swatch-popover') || !!target.closest('.memo-footer')
    || !!target.closest('.confirm-overlay') || !!target.closest('.pages-menu')
    || !!target.closest('.live-banner') || !!target.closest('.p-link-pill');
}

document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (contextMenuSuppressed(e.target) || isAnyDialogOpen()) return;
  openContextMenu(e.clientX, e.clientY, false);
});

// Keyboard entry point for the context menu (Menu key / Shift+F10).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
  const onEditable = e.target instanceof Element && !!e.target.closest('input, textarea');
  if (onEditable || isAnyDialogOpen()) return;
  e.preventDefault();
  openContextMenu(window.innerWidth / 2 - 88, window.innerHeight / 2 - 50, true);
});

// Single global click handler: dismiss context menu + pages menu + swatch popover
let suppressNextDocumentClick = false;

document.addEventListener('click', (e) => {
  if (suppressNextDocumentClick) {
    suppressNextDocumentClick = false;
    return;
  }
  if (!contextMenu.contains(e.target)) {
    hideContextMenu();
  }
  if (!pagesMenu.contains(e.target) && !pageMenuBtn.contains(e.target)) {
    hidePagesMenu();
  }
  if (swatchPopover && !swatchPopover.contains(e.target) && (!colorTriggerBtn || !colorTriggerBtn.contains(e.target))) {
    hideSwatchPopover();
  }
});

// Dismiss menus on Escape key
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (contextMenu.style.display === 'block') hideContextMenu(true);
    if (pagesMenu.style.display === 'block') hidePagesMenu(true);
    if (swatchPopover && swatchPopover.classList.contains('open')) hideSwatchPopover(true);
  }
});

// Roving focus inside the context menu (inline swatches included).
contextMenu.addEventListener('keydown', (e) => {
  if (contextMenu.style.display !== 'block') return;
  const items = menuFocusableItems(contextMenu);
  if (!items.length) return;
  const activeIndex = items.indexOf(document.activeElement);
  const active = activeIndex >= 0 ? items[activeIndex] : null;

  switch (e.key) {
    case 'ArrowDown':
    case 'ArrowRight':
      e.preventDefault();
      focusMenuItemAt(items, activeIndex < 0 ? 0 : activeIndex + 1);
      break;
    case 'ArrowUp':
    case 'ArrowLeft':
      e.preventDefault();
      focusMenuItemAt(items, activeIndex < 0 ? items.length - 1 : activeIndex - 1);
      break;
    case 'Home':
      e.preventDefault();
      if (items[0]) items[0].focus();
      break;
    case 'End':
      e.preventDefault();
      if (items[items.length - 1]) items[items.length - 1].focus();
      break;
    case 'Enter':
    case ' ':
      e.preventDefault();
      if (active) active.click();
      break;
    case 'Escape':
      e.preventDefault();
      hideContextMenu(true);
      break;
  }
});

// Context Menu: Create New Note
function handleMenuNewNote() {
  createNewNoteWindow();
  hideContextMenu();
}
menuNewNote.addEventListener('click', handleMenuNewNote);

// Context Menu: Copy current page content
if (menuCopyPage) {
  menuCopyPage.addEventListener('click', async () => {
    hideContextMenu();
    const title = memoTitleInput.value.trim();
    const body = memoTextarea.value;
    const text = title ? (body ? `${title}\n${body}` : title) : body;
    const ok = await copyTextToClipboard(text);
    showToast(ok ? '已复制本页' : '复制失败');
  });
}

// Context Menu: Remove completed tasks
if (menuClearDone) {
  menuClearDone.addEventListener('click', () => {
    if (menuClearDone.getAttribute('aria-disabled') === 'true') return;
    hideContextMenu();
    if (!NoteUtilsGlobal || typeof NoteUtilsGlobal.removeCompletedTasks !== 'function') return;
    const { content, removedCount } = NoteUtilsGlobal.removeCompletedTasks(memoTextarea.value);
    if (removedCount <= 0) return;
    memoTextarea.value = content;
    triggerAutoSave();
    updateTaskProgress(memoTextarea.value);
    renderPreview();
    showToast(`已清理 ${removedCount} 项已完成任务`);
  });
}

async function detachPageAt(targetIndex) {
  if (notePages.length <= 1) return;
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= notePages.length) return;
  await runPageAction(async () => {
    const saved = await flushPendingSave();
    if (!saved) {
      showToast('保存失败，暂无法拆分页面');
      return;
    }
    const removedPage = notePages[targetIndex];
    const survivingOldUids = notePages
      .filter((_, idx) => idx !== targetIndex)
      .map((page) => ensurePageUid(page));
    let detachedCommitted = false;
    try {
      const detachRes = await window.memoAPI.detachPageToNote(noteId, targetIndex);
      detachedCommitted = true;
      let sourceNote = detachRes && detachRes.sourceNote ? detachRes.sourceNote : null;
      if (!sourceNote) {
        sourceNote = await window.memoAPI.getNoteData(noteId);
      }
      if (!sourceNote || !Array.isArray(sourceNote.pages) || sourceNote.pages.length === 0) {
        showUnavailableState('拆分成功，但刷新源便签状态失败：请点击重试以防覆盖。');
        return;
      }

      if (removedPage) {
        clearPageTimers(ensurePageUid(removedPage));
      }
      notePages = sourceNote.pages.map((page, idx) => {
        const nextPage = {
          title: page.title || '',
          content: page.content || ''
        };
        if (idx < survivingOldUids.length) {
          pageUidMap.set(nextPage, survivingOldUids[idx]);
        } else {
          ensurePageUid(nextPage);
        }
        return nextPage;
      });
      currentPageIndex = Math.min(
        sourceNote.currentPageIndex !== undefined ? sourceNote.currentPageIndex : 0,
        notePages.length - 1
      );
      clearLastDeletedPage(true);
      loadPageContent();
      showToast('已拆分为独立便签');
    } catch (e) {
      console.error('detachPageToNote failed:', e);
      if (detachedCommitted) {
        showUnavailableState('拆分成功，但刷新源便签状态失败：请点击重试以防覆盖。');
      } else {
        showToast('拆分页面失败');
      }
    }
  });
}

// Context Menu: Detach current page to standalone note window
if (menuDetachPage) {
  menuDetachPage.addEventListener('click', () => {
    if (notePages.length <= 1) return;
    hideContextMenu();
    void detachPageAt(currentPageIndex);
  });
}

// Context Menu: Quit application
if (menuQuitApp) {
  menuQuitApp.addEventListener('click', async () => {
    hideContextMenu();
    if (!document.body.classList.contains('note-unavailable')) {
      const saved = await flushPendingSave();
      if (!saved) {
        console.error('quit aborted: the final update was not delivered');
        showToast('保存失败，暂无法退出');
        return;
      }
    }
    try {
      await window.memoAPI.quitApp();
    } catch (e) {
      console.error('quitApp failed:', e);
    }
  });
}

// Theme Swatches (both top popover and context menu)
function bindThemeItem(item) {
  const activate = async (e) => {
    if (e) e.stopPropagation();
    const selectedColor = item.getAttribute('data-color');
    applyTheme(selectedColor);
    hideContextMenu();
    hideSwatchPopover();
    await safeUpdateNote({ color: selectedColor });
  };
  item.addEventListener('click', activate);
}
getThemeSwatches().forEach(bindThemeItem);

// Opacity segmented control (solid / translucent / frosted)
getOpacityButtons().forEach((btn) => {
  btn.addEventListener('click', async (e) => {
    if (e) e.stopPropagation();
    const preset = btn.getAttribute('data-opacity');
    if (!preset) return;
    applyOpacityPreset(preset);
    hideContextMenu();
    await safeUpdateNote({ opacityPreset: preset });
  });
});

// Skin choices (both top popover and context menu)
getSkinChoices().forEach((btn) => {
  btn.addEventListener('click', (e) => {
    if (e) e.stopPropagation();
    const targetSkin = btn.getAttribute('data-skin');
    if (!targetSkin) return;
    applySkin(targetSkin);
    hideContextMenu();
    void safeUpdateNote({ skin: targetSkin });
  });
});

// --- Page outline jump-to-page menu & drag/keyboard reorder ---

let activePagesDragCleanup = null;
let suppressNextPagesMenuClick = false;

function cancelPagesDrag() {
  if (typeof activePagesDragCleanup === 'function') {
    activePagesDragCleanup();
    activePagesDragCleanup = null;
  }
}

function updatePagesDropIndicator(items, fromIndex, slot) {
  items.forEach((el) => el.classList.remove('drop-before', 'drop-after'));
  if (slot === fromIndex || slot === fromIndex + 1) return;
  if (slot < items.length) {
    items[slot].classList.add('drop-before');
  } else if (items.length > 0) {
    items[items.length - 1].classList.add('drop-after');
  }
}

async function commitPageReorder(fromIndex, toIndex, focusAfterIndex = -1) {
  if (fromIndex === toIndex || notePages.length <= 1) return;
  await runPageAction(async () => {
    await flushPendingSave();
    const result = NoteUtilsGlobal && typeof NoteUtilsGlobal.reorderPages === 'function'
      ? NoteUtilsGlobal.reorderPages(notePages, currentPageIndex, fromIndex, toIndex)
      : null;
    if (!result) return;
    notePages = result.pages;
    currentPageIndex = result.currentPageIndex;
    clearLastDeletedPage(true);
    updatePageControls();
    if (pagesMenu.style.display === 'block') {
      renderPagesMenu(focusAfterIndex);
    }
    await safeUpdateNote({
      pages: notePages,
      currentPageIndex
    });
  });
  if (focusAfterIndex >= 0 && pagesMenu.style.display === 'block') {
    const items = pagesMenuList.querySelectorAll('.pages-menu-item');
    if (items[focusAfterIndex]) items[focusAfterIndex].focus();
  }
}

function startPagesDrag(downEvent, fromIndex, sourceItem) {
  cancelPagesDrag();
  downEvent.preventDefault();

  const items = [...pagesMenuList.querySelectorAll('.pages-menu-item')];
  const startX = downEvent.clientX;
  const startY = downEvent.clientY;
  let active = false;
  let targetSlot = fromIndex;

  const cleanup = () => {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerEnd);
    window.removeEventListener('pointercancel', onPointerEnd);
    pagesMenuList.classList.remove('is-reordering');
    sourceItem.classList.remove('dragging');
    items.forEach((el) => el.classList.remove('drop-before', 'drop-after'));
    if (activePagesDragCleanup === cleanup) {
      activePagesDragCleanup = null;
    }
  };

  const onPointerMove = (moveEvent) => {
    if (!active) {
      if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) {
        return;
      }
      active = true;
      pagesMenuList.classList.add('is-reordering');
      sourceItem.classList.add('dragging');
    }

    const listRect = pagesMenuList.getBoundingClientRect();
    if (moveEvent.clientY < listRect.top + 18) {
      pagesMenuList.scrollTop -= 6;
    } else if (moveEvent.clientY > listRect.bottom - 18) {
      pagesMenuList.scrollTop += 6;
    }

    let slot = items.length;
    for (let i = 0; i < items.length; i += 1) {
      const rect = items[i].getBoundingClientRect();
      if (moveEvent.clientY < rect.top + rect.height / 2) {
        slot = i;
        break;
      }
    }
    targetSlot = slot;
    updatePagesDropIndicator(items, fromIndex, slot);
  };

  const onPointerEnd = (endEvent) => {
    const wasActive = active;
    cleanup();
    if (!wasActive) return;

    suppressNextPagesMenuClick = true;
    suppressNextDocumentClick = true;
    setTimeout(() => {
      suppressNextPagesMenuClick = false;
      suppressNextDocumentClick = false;
    }, 0);

    if (endEvent.type !== 'pointerup') return;

    let toIndex = fromIndex;
    if (targetSlot < fromIndex) {
      toIndex = targetSlot;
    } else if (targetSlot > fromIndex + 1) {
      toIndex = targetSlot - 1;
    }
    if (toIndex !== fromIndex) {
      void commitPageReorder(fromIndex, toIndex);
    }
  };

  activePagesDragCleanup = cleanup;
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerEnd);
  window.addEventListener('pointercancel', onPointerEnd);
}

// Render and populate the page jump menu
function renderPagesMenu(focusIndex = -1) {
  cancelPagesDrag();
  pagesMenuList.innerHTML = '';
  const canReorder = notePages.length > 1;
  notePages.forEach((page, index) => {
    const item = document.createElement('div');
    item.className = 'pages-menu-item';
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.dataset.pageIndex = String(index);
    if (index === currentPageIndex) {
      item.classList.add('active');
      item.setAttribute('aria-current', 'true');
    }

    // Get title display name: Priority title, then text first line, then 无标题
    const titleText = NoteUtilsGlobal && typeof NoteUtilsGlobal.resolvePageTitle === 'function'
      ? NoteUtilsGlobal.resolvePageTitle(page, '无标题')
      : (((page.title || '').trim()) || extractTitleFromText(page.content || '') || '无标题');

    if (canReorder) {
      const handle = document.createElement('span');
      handle.className = 'pages-menu-handle';
      handle.setAttribute('aria-hidden', 'true');
      handle.title = '拖动调整页序';
      handle.innerHTML = '<svg viewBox="0 0 10 14" width="10" height="14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.1"/><circle cx="7" cy="3" r="1.1"/><circle cx="3" cy="7" r="1.1"/><circle cx="7" cy="7" r="1.1"/><circle cx="3" cy="11" r="1.1"/><circle cx="7" cy="11" r="1.1"/></svg>';
      item.appendChild(handle);
      item.title = `${titleText}（拖动或 Alt+↑/↓ 调整顺序）`;
    }

    const label = document.createElement('span');
    label.className = 'pages-menu-label';
    label.textContent = `${index + 1}. ${titleText}`;
    item.appendChild(label);

    if (canReorder) {
      const detachBtn = document.createElement('button');
      detachBtn.type = 'button';
      detachBtn.className = 'pages-menu-detach-btn';
      detachBtn.title = '拆分为独立便签';
      detachBtn.setAttribute('aria-label', `拆分第 ${index + 1} 页为独立便签`);
      detachBtn.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14L21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';
      item.appendChild(detachBtn);

      item.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || pageActionGuard.busy || e.target.closest('.pages-menu-detach-btn')) return;
        startPagesDrag(e, index, item);
      });
    }

    // Click item to jump (or detach when clicking the inline detach button)
    item.addEventListener('click', async (e) => {
      if (e.target.closest('.pages-menu-detach-btn')) {
        e.stopPropagation();
        hidePagesMenu();
        void detachPageAt(index);
        return;
      }
      if (suppressNextPagesMenuClick) {
        suppressNextPagesMenuClick = false;
        return;
      }
      if (e.target.closest('.pages-menu-handle')) return;
      // Flush pending edits before switching to avoid stale-timer overwrite
      await flushPendingSave();

      currentPageIndex = index;
      loadPageContent();
      hidePagesMenu(true);
      await safeUpdateNote({ currentPageIndex });
    });

    pagesMenuList.appendChild(item);
  });

  if (focusIndex >= 0) {
    const items = pagesMenuList.querySelectorAll('.pages-menu-item');
    if (items[focusIndex]) items[focusIndex].focus();
  }
}

// Toggle Pages list menu via the dedicated page-menu button
function togglePagesMenu(e, viaKeyboard = false) {
  if (e) e.stopPropagation();

  if (pagesMenu.style.display === 'block') {
    hidePagesMenu();
    return;
  }

  // Hide context menu and swatch popover if open
  hideContextMenu();
  hideSwatchPopover();

  // Sync active page before rendering menu list
  syncCurrentPage();

  // Render and show
  renderPagesMenu();
  pagesMenu.style.display = 'block';
  pageMenuBtn.setAttribute('aria-expanded', 'true');
  pagesMenuTrigger = pageMenuBtn;
  if (viaKeyboard) {
    const first = pagesMenuList.querySelector('.pages-menu-item');
    if (first) first.focus();
  }
}

pageMenuBtn.addEventListener('click', (e) => togglePagesMenu(e, e.detail === 0));

// Roving focus & Alt+Arrow reordering inside the page-jump menu
pagesMenu.addEventListener('keydown', (e) => {
  if (pagesMenu.style.display !== 'block') return;
  const items = menuFocusableItems(pagesMenu);
  if (!items.length) return;
  const activeIndex = items.indexOf(document.activeElement);

  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      if (activeIndex < 0 || notePages.length <= 1) return;
      const toIndex = e.key === 'ArrowUp' ? activeIndex - 1 : activeIndex + 1;
      if (toIndex < 0 || toIndex >= notePages.length) return;
      void commitPageReorder(activeIndex, toIndex, toIndex);
      return;
    }
  }

  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      focusMenuItemAt(items, activeIndex < 0 ? 0 : activeIndex + 1);
      break;
    case 'ArrowUp':
      e.preventDefault();
      focusMenuItemAt(items, activeIndex < 0 ? items.length - 1 : activeIndex - 1);
      break;
    case 'Home':
      e.preventDefault();
      if (items[0]) items[0].focus();
      break;
    case 'End':
      e.preventDefault();
      if (items[items.length - 1]) items[items.length - 1].focus();
      break;
    case 'Enter':
    case ' ':
      e.preventDefault();
      if (items[activeIndex]) items[activeIndex].click();
      break;
    case 'Escape':
      e.preventDefault();
      hidePagesMenu(true);
      break;
  }
});

// Close Note Action (flush pending edits and close window directly)
closeBtn.addEventListener('click', async () => {
  if (!document.body.classList.contains('note-unavailable')) {
    const saved = await flushPendingSave();
    if (!saved) {
      console.error('close aborted: the final update was not delivered');
      showToast('保存失败，暂无法关闭窗口');
      return;
    }
  }
  try {
    await window.memoAPI.closeWindow(noteId);
  } catch (e) {
    console.error('closeWindow failed:', e);
    showToast('关闭窗口失败');
  }
});

// List editing: Enter continues/exits lists, Shift+Enter breaks lines inside
// an item, Tab/Shift+Tab indent list lines. 预览与缩进共用“2 空格 = 1 层、最多
// 3 层”的映射（0/2/4 个前导空格）。
const LIST_INDENT = '  ';
const LIST_MAX_INDENT_SPACES = 4;

function textareaLineBounds(val, pos) {
  const start = val.lastIndexOf('\n', pos - 1) + 1;
  const rawEnd = val.indexOf('\n', pos);
  return { start, end: rawEnd === -1 ? val.length : rawEnd };
}

// 在清单/列表行上接管 Tab：缩进或减少一层缩进；非列表行保留平台默认行为
// （Tab 移出焦点）。始终 preventDefault，焦点不会离开编辑器。
function handleListIndent(e) {
  const textarea = memoTextarea;
  const startPos = textarea.selectionStart;
  const endPos = textarea.selectionEnd;
  if (startPos !== endPos) return; // 有选区时保留默认行为

  const val = textarea.value;
  const { start: lineStart } = textareaLineBounds(val, startPos);
  const line = val.substring(lineStart, textareaLineBounds(val, startPos).end);

  if (!/^\s*[-*+]\s/.test(line)) return;

  e.preventDefault();
  const leading = line.match(/^[\t ]*/)[0];
  const indentWidth = leading.replace(/\t/g, LIST_INDENT).length;

  if (!e.shiftKey) {
    if (indentWidth >= LIST_MAX_INDENT_SPACES) return; // 已到三层上限，仅吞掉按键
    textarea.value = val.slice(0, lineStart) + LIST_INDENT + val.slice(lineStart);
    textarea.selectionStart = textarea.selectionEnd = startPos + LIST_INDENT.length;
  } else {
    if (indentWidth === 0) return;
    // 减少一层：单个制表符或至多 2 个空格。
    const removeCount = leading[0] === '\t' ? 1 : Math.min(2, leading.length);
    textarea.value = val.slice(0, lineStart) + val.slice(lineStart + removeCount);
    textarea.selectionStart = textarea.selectionEnd = Math.max(lineStart, startPos - removeCount);
  }
  triggerAutoSave();
}

// Auto-expand list items on Enter (helpful for task lists)
memoTextarea.addEventListener('keydown', (e) => {
  // Never hijack keys while an IME is composing (Chinese/Japanese input):
  // Enter/Shift+Enter/Tab 都必须先让位于输入法组合。
  if (e.isComposing || e.keyCode === 229) return;

  // Shift+Enter: insert a plain line break inside the current item instead of
  // starting a new list item.
  if (e.key === 'Enter' && e.shiftKey) return;

  if (e.key === 'Enter') {
    const textarea = e.target;
    const startPos = textarea.selectionStart;
    const endPos = textarea.selectionEnd;
    const val = textarea.value;

    if (startPos !== endPos) return; // 有选区时保留默认（换行替换选区）

    const { start: lineStart } = textareaLineBounds(val, startPos);
    const currentLine = val.substring(lineStart, startPos);

    // Match "- [ ] ", "- [x] ", or "- " / "* " / "+ " prefix
    const checkListMatch = currentLine.match(/^(\s*-\s*\[[ xX]\]\s*)/);
    const bulletMatch = checkListMatch ? null : currentLine.match(/^(\s*[-*+]\s+)/);

    if (!checkListMatch && !bulletMatch) return;

    const prefix = (checkListMatch || bulletMatch)[1];
    if (currentLine.slice(prefix.length).trim() === '') {
      // Empty list item: drop the prefix and leave the list with a plain line.
      e.preventDefault();
      textarea.value = val.substring(0, lineStart) + '\n' + val.substring(startPos);
      textarea.selectionStart = textarea.selectionEnd = lineStart + 1;
      triggerAutoSave();
      return;
    }

    e.preventDefault();
    // New list item starts unchecked
    const newPrefix = checkListMatch ? prefix.replace(/\[[xX]\]/, '[ ]') : prefix;
    const insertion = '\n' + newPrefix;
    textarea.value = val.substring(0, startPos) + insertion + val.substring(endPos);
    textarea.selectionStart = textarea.selectionEnd = startPos + insertion.length;
    triggerAutoSave();
    return;
  }

  if (e.key === 'Tab') {
    handleListIndent(e);
    return;
  }

  // Esc exits edit mode back to preview
  if (e.key === 'Escape') {
    e.preventDefault();
    memoTextarea.blur();
    switchToPreviewMode();
    return;
  }

  // Editor formatting shortcuts: Ctrl+B (bold), Ctrl+I (italic), Ctrl+L (toggle checklist)
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const lower = e.key.toLowerCase();
    if (lower === 'b' || lower === 'i') {
      e.preventDefault();
      const wrap = lower === 'b' ? '**' : '*';
      const start = memoTextarea.selectionStart;
      const end = memoTextarea.selectionEnd;
      const val = memoTextarea.value;
      const selected = val.slice(start, end);
      memoTextarea.value = val.slice(0, start) + wrap + selected + wrap + val.slice(end);
      memoTextarea.setSelectionRange(start + wrap.length, end + wrap.length);
      triggerAutoSave();
      return;
    }
    if (lower === 'l') {
      e.preventDefault();
      const pos = memoTextarea.selectionStart;
      const val = memoTextarea.value;
      const { start: lineStart, end: lineEnd } = textareaLineBounds(val, pos);
      const line = val.slice(lineStart, lineEnd);
      const isChecklist = /^\s*-\s*\[[ xX]\]\s*/.test(line);
      const nextLine = isChecklist
        ? line.replace(/^(\s*)-\s*\[[ xX]\]\s*/, '$1')
        : `- [ ] ${line}`;
      const delta = nextLine.length - line.length;
      memoTextarea.value = val.slice(0, lineStart) + nextLine + val.slice(lineEnd);
      const nextPos = Math.max(lineStart, pos + delta);
      memoTextarea.setSelectionRange(nextPos, nextPos);
      triggerAutoSave();
      updateTaskProgress(memoTextarea.value);
    }
  }
});

// Global window shortcuts (skipped while IME composing or dialog open)
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || isAnyDialogOpen()) return;
  if (document.body.classList.contains('note-unavailable')) return;

  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (pagesMenu.style.display === 'block') return;
    if (e.key === 'ArrowUp' && !isShaded) {
      e.preventDefault();
      void setNoteShaded(true);
    } else if (e.key === 'ArrowDown' && isShaded) {
      e.preventDefault();
      void setNoteShaded(false);
    }
    return;
  }

  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;

  const lower = e.key.toLowerCase();
  if (lower === 'k' && !e.shiftKey) {
    e.preventDefault();
    void window.memoAPI.openNoteHub(currentSkin);
    return;
  }
  if (lower === 's' && e.shiftKey) {
    e.preventDefault();
    void toggleNoteShaded();
    return;
  }
  if (lower === 'p' && e.shiftKey) {
    e.preventDefault();
    pinBtn.click();
    return;
  }

  if (isShaded) return;

  if (lower === 'z' && !e.shiftKey) {
    const inEditable = document.activeElement === memoTextarea || document.activeElement === memoTitleInput;
    if (!inEditable && lastDeletedPage) {
      e.preventDefault();
      void undoLastDeletedPage();
    }
  } else if (lower === 'n' && !e.shiftKey) {
    e.preventDefault();
    createNewNoteWindow();
  } else if (lower === 't' && !e.shiftKey) {
    e.preventDefault();
    addPageBtn.click();
  } else if (e.key === '[') {
    e.preventDefault();
    if (!prevPageBtn.disabled) prevPageBtn.click();
  } else if (e.key === ']') {
    e.preventDefault();
    if (!nextPageBtn.disabled) nextPageBtn.click();
  }
});

// --- Page Control Event Handlers ---

// Flip to previous page
prevPageBtn.addEventListener('click', async () => {
  await runPageAction(async () => {
    await flushPendingSave();
    if (currentPageIndex > 0) {
      currentPageIndex--;
      loadPageContent();
      await safeUpdateNote({ currentPageIndex });
    }
  });
});

// Flip to next page
nextPageBtn.addEventListener('click', async () => {
  await runPageAction(async () => {
    await flushPendingSave();
    if (currentPageIndex < notePages.length - 1) {
      currentPageIndex++;
      loadPageContent();
      await safeUpdateNote({ currentPageIndex });
    }
  });
});

// Add a new blank page
addPageBtn.addEventListener('click', async () => {
  await runPageAction(async () => {
    await flushPendingSave();
    clearLastDeletedPage(true);

    // Insert new empty page after the current page index
    const newPage = { title: '', content: '' };
    ensurePageUid(newPage);
    notePages.splice(currentPageIndex + 1, 0, newPage);
    currentPageIndex++;

    loadPageContent();
    memoTitleInput.focus(); // Focus the title input of new page first
    await safeUpdateNote({
      pages: notePages,
      currentPageIndex
    });
  });
});

// Delete active page action (non-blocking immediate delete + 5s undo toast)
deletePageBtn.addEventListener('click', async () => {
  if (notePages.length <= 1) return;
  await runPageAction(async () => {
    await flushPendingSave();
    await deleteCurrentPageWithUndo();
  });
});

// Delete-note confirmation (whole note)
menuDeleteNote.addEventListener('click', () => {
  hideContextMenu();
  openDialog(noteDeleteOverlay, cancelDeleteNoteBtn);
});

cancelDeleteNoteBtn.addEventListener('click', () => {
  closeDialog(noteDeleteOverlay);
});

confirmDeleteNoteBtn.addEventListener('click', async () => {
  closeDialog(noteDeleteOverlay);
  try {
    await window.memoAPI.deleteNote(noteId);
  } catch (e) {
    console.error('deleteNote failed:', e);
  }
});

// Missing-note state: retry re-runs initNote, close destroys the window.
memoStateRetryBtn.addEventListener('click', () => {
  hideUnavailableState();
  initNote();
});
memoStateCloseBtn.addEventListener('click', async () => {
  try {
    await window.memoAPI.closeWindow(noteId);
  } catch (e) {
    console.error('closeWindow (unavailable state) failed:', e);
  }
});

// Dialog keyboard support: Escape cancels, Tab stays inside the dialog.
bindDialog(noteDeleteOverlay, () => {
  closeDialog(noteDeleteOverlay);
});

// Internal function to perform page deletion and arm single-step undo toast
async function deleteCurrentPageWithUndo() {
  if (notePages.length <= 1) return;
  let result = null;
  if (NoteUtilsGlobal && typeof NoteUtilsGlobal.deletePageAt === 'function') {
    result = NoteUtilsGlobal.deletePageAt(notePages, currentPageIndex);
  } else {
    const deletedPage = {
      title: notePages[currentPageIndex]?.title || '',
      content: notePages[currentPageIndex]?.content || ''
    };
    const deletedIndex = currentPageIndex;
    const nextPages = notePages.slice();
    nextPages.splice(deletedIndex, 1);
    result = {
      pages: nextPages,
      currentPageIndex: Math.min(deletedIndex, nextPages.length - 1),
      deleted: { page: deletedPage, index: deletedIndex }
    };
  }
  if (!result) return;

  notePages = result.pages;
  currentPageIndex = result.currentPageIndex;
  const deletedEntry = result.deleted;
  if (deletedEntry && deletedEntry.page) {
    clearPageTimers(ensurePageUid(deletedEntry.page));
  }
  loadPageContent();
  await safeUpdateNote({
    pages: notePages,
    currentPageIndex
  });

  clearUndoExpireTimer();
  lastDeletedPage = deletedEntry;
  undoExpireTimer = setTimeout(() => {
    undoExpireTimer = null;
    if (lastDeletedPage === deletedEntry) {
      lastDeletedPage = null;
    }
  }, 5000);
  showToast(`已删除第 ${deletedEntry.index + 1} 页`, {
    durationMs: 5000,
    actionLabel: '撤销',
    onAction: undoLastDeletedPage
  });
}

async function undoLastDeletedPage() {
  if (!lastDeletedPage) return;

  await runPageAction(async () => {
    const pending = lastDeletedPage;
    if (!pending) return;
    clearLastDeletedPage(true);
    await flushPendingSave();
    let restored = null;
    if (NoteUtilsGlobal && typeof NoteUtilsGlobal.restoreDeletedPage === 'function') {
      restored = NoteUtilsGlobal.restoreDeletedPage(notePages, pending);
    } else {
      const insertAt = Math.min(Math.max(0, pending.index || 0), notePages.length);
      const nextPages = notePages.slice();
      nextPages.splice(insertAt, 0, {
        title: pending.page?.title || '',
        content: pending.page?.content || ''
      });
      restored = { pages: nextPages, currentPageIndex: insertAt };
    }
    if (!restored) return;

    restored.pages.forEach((page) => ensurePageUid(page));
    notePages = restored.pages;
    currentPageIndex = restored.currentPageIndex;
    loadPageContent();
    await safeUpdateNote({
      pages: notePages,
      currentPageIndex
    });
  });
}

// Initialize on load
document.addEventListener('DOMContentLoaded', initNote);

// --- P0 persistence protocol --------------------------------------------------

window.memoAPI.onFlushBeforeClose(async (requestId) => {
  const saved = await flushPendingSave();
  if (!saved) {
    console.error('not acknowledging close: the final update was not delivered');
    return;
  }
  try {
    await window.memoAPI.ackClose(requestId);
  } catch (e) {
    console.error('flush_ack_close failed:', e);
  }
}).catch((e) => console.error('listen flush-before-close failed:', e));

window.memoAPI.onFlushBeforeQuit(async (requestId) => {
  const saved = await flushPendingSave();
  if (!saved) {
    console.error('not acknowledging quit: the final update was not delivered');
    return;
  }
  try {
    await window.memoAPI.ackQuit(requestId);
  } catch (e) {
    console.error('flush_ack_quit failed:', e);
  }
}).catch((e) => console.error('listen flush-before-quit failed:', e));

window.memoAPI.onStoreHealth(updateSaveStatus)
  .catch((e) => console.error('listen store health failed:', e));

window.memoAPI.getStoreStatus()
  .then(updateSaveStatus)
  .catch((e) => console.error('getStoreStatus failed:', e));

// --- #6 Screen-Edge Magnetic Dock & #7 Clipboard Collector --------------------

function applyDockClasses(edge, collapsed) {
  document.body.classList.toggle('dock-left', edge === 'left');
  document.body.classList.toggle('dock-right', edge === 'right');
  document.body.classList.toggle('dock-collapsed', Boolean(edge) && Boolean(collapsed));
  if (dockBtn) {
    dockBtn.setAttribute('aria-pressed', edge ? 'true' : 'false');
    dockBtn.title = edge ? '解除贴边抽屉' : '贴边自动隐藏抽屉';
  }
}

function clearDockCollapseTimer() {
  if (dockCollapseTimer) {
    clearTimeout(dockCollapseTimer);
    dockCollapseTimer = null;
  }
}

function canAutoCollapseDock() {
  if (!dockEdge || isDockCollapsed) return false;
  if (document.body.classList.contains('note-unavailable')) return false;
  if (
    document.activeElement === memoTextarea ||
    document.activeElement === memoTitleInput ||
    memoTextarea.style.display !== 'none'
  ) {
    return false;
  }
  if (
    contextMenu.style.display === 'block' ||
    pagesMenu.style.display === 'block' ||
    (swatchPopover && swatchPopover.classList.contains('open')) ||
    isAnyDialogOpen()
  ) {
    return false;
  }
  return true;
}

if (dockBtn) {
  dockBtn.addEventListener('click', async () => {
    clearDockCollapseTimer();
    if (dockEdge) {
      dockEdge = null;
      isDockCollapsed = false;
      applyDockClasses(null, false);
      try {
        await window.memoAPI.setNoteDockState(noteId, null, false);
        showToast('已恢复自由悬浮窗口');
      } catch (e) {
        console.error('undock failed:', e);
      }
    } else {
      if (memoTextarea && memoTextarea.style.display !== 'none') {
        memoTextarea.style.display = 'none';
        memoPreview.style.display = 'block';
        renderPreview();
        updateSkinCelebration();
      }
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      dockEdge = 'right';
      isDockCollapsed = true;
      applyDockClasses('right', true);
      try {
        await window.memoAPI.setNoteDockState(noteId, 'right', true);
      } catch (e) {
        console.error('dock right failed:', e);
      }
    }
  });
}

if (edgeEar) {
  edgeEar.addEventListener('click', () => {
    clearDockCollapseTimer();
    if (dockEdge && isDockCollapsed) {
      isDockCollapsed = false;
      applyDockClasses(dockEdge, false);
      if (typeof window.memoAPI.setNoteDockState === 'function') {
        void window.memoAPI.setNoteDockState(noteId, dockEdge, false).catch((e) => {
          console.error('expand dock failed:', e);
        });
      }
    }
  });
}

document.documentElement.addEventListener('mouseenter', () => {
  clearDockCollapseTimer();
  if (dockEdge && isDockCollapsed) {
    isDockCollapsed = false;
    applyDockClasses(dockEdge, false);
    if (typeof window.memoAPI.setNoteDockState === 'function') {
      void window.memoAPI.setNoteDockState(noteId, dockEdge, false).catch((e) => {
        console.error('expand dock failed:', e);
      });
    }
  }
});

document.documentElement.addEventListener('mouseleave', () => {
  if (!dockEdge || isDockCollapsed) return;
  clearDockCollapseTimer();
  dockCollapseTimer = setTimeout(() => {
    dockCollapseTimer = null;
    if (!canAutoCollapseDock()) return;
    isDockCollapsed = true;
    applyDockClasses(dockEdge, true);
    if (typeof window.memoAPI.setNoteDockState === 'function') {
      void window.memoAPI.setNoteDockState(noteId, dockEdge, true).catch((e) => {
        console.error('collapse dock failed:', e);
      });
    }
  }, 380);
});

function updateCollectorUI() {
  if (collectorBtn) {
    collectorBtn.setAttribute('aria-pressed', collectorEnabled ? 'true' : 'false');
  }
  updateLiveBanner();
}

async function setClipboardCollectorEnabled(targetEnabled) {
  try {
    const actual = await window.memoAPI.setClipboardCollector(noteId, targetEnabled);
    collectorEnabled = Boolean(actual);
    if (collectorEnabled) {
      collectedCount = 0;
      updateCollectorUI();
      showToast('已开启剪贴板收集：外部 Ctrl+C 自动追加');
    } else {
      updateCollectorUI();
      showToast('已停止剪贴板收集');
    }
  } catch (e) {
    console.error('setClipboardCollector failed:', e);
    showToast('剪贴板收集开关失败');
  }
}

if (collectorBtn) {
  collectorBtn.addEventListener('click', () => {
    void setClipboardCollectorEnabled(!collectorEnabled);
  });
}

if (liveBannerBtn) {
  liveBannerBtn.addEventListener('click', () => {
    if (liveBanner && liveBanner.classList.contains('mode-timer')) {
      const nowMs = Date.now();
      for (const entry of timerStore.values()) {
        if (entry.state === 'due') {
          resetTimerState(entry, nowMs);
        }
      }
      memoPreview.querySelectorAll('.p-timer-pill').forEach((pill) => {
        const domKey = pill.getAttribute('data-timer-key');
        const entry = domKey ? timerStore.get(domKey) : null;
        if (entry) updateTimerPillDom(pill, entry);
      });
      updateTimerRingingState();
      showToast('已确认倒计时提醒');
      return;
    }
    if (collectorEnabled) {
      void setClipboardCollectorEnabled(false);
    }
  });
}

function getCopiedSelectionText(target) {
  if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) {
    const start = target.selectionStart;
    const end = target.selectionEnd;
    if (typeof start === 'number' && typeof end === 'number' && end > start) {
      return target.value.slice(start, end);
    }
  }
  return window.getSelection()?.toString() || '';
}

document.addEventListener('copy', (e) => {
  const copied = getCopiedSelectionText(e.target);
  if (copied && copied.trim() && typeof window.memoAPI.ignoreNextClipboardText === 'function') {
    void window.memoAPI.ignoreNextClipboardText(copied).catch(() => {});
  }
});

if (typeof window.memoAPI.onDockChanged === 'function') {
  window.memoAPI.onDockChanged((edge) => {
    dockEdge = edge === 'left' || edge === 'right' ? edge : null;
    if (!dockEdge) {
      clearDockCollapseTimer();
      isDockCollapsed = false;
    }
    applyDockClasses(dockEdge, isDockCollapsed);
  }).catch((e) => console.error('listen dock-changed failed:', e));
}

if (typeof window.memoAPI.onDockExpanded === 'function') {
  window.memoAPI.onDockExpanded(() => {
    clearDockCollapseTimer();
    if (dockEdge) {
      isDockCollapsed = false;
      applyDockClasses(dockEdge, false);
    }
  }).catch((e) => console.error('listen dock-expanded failed:', e));
}

if (typeof window.memoAPI.onCollectorStopped === 'function') {
  window.memoAPI.onCollectorStopped(() => {
    if (!collectorEnabled) return;
    collectorEnabled = false;
    updateCollectorUI();
    showToast('剪贴板收集已在另一张便签开启');
  }).catch((e) => console.error('listen collector-stopped failed:', e));
}

if (typeof window.memoAPI.onClipboardCaptured === 'function') {
  window.memoAPI.onClipboardCaptured((clipText) => {
    if (!collectorEnabled || document.body.classList.contains('note-unavailable')) return;
    if (!NoteUtilsGlobal || typeof NoteUtilsGlobal.appendCollectedClip !== 'function') return;

    const result = NoteUtilsGlobal.appendCollectedClip(memoTextarea.value, clipText);
    if (!result || result.appendedLineIndex < 0) return;

    memoTextarea.value = result.content;
    collectedCount += 1;
    updateCollectorUI();
    triggerAutoSave();
    updateTaskProgress(memoTextarea.value);
    updateShadeTitle();

    lastFlashedLine = result.appendedLineIndex;
    if (flashClearTimer) clearTimeout(flashClearTimer);
    flashClearTimer = setTimeout(() => {
      lastFlashedLine = -1;
      flashClearTimer = null;
    }, 1500);

    if (memoTextarea.style.display === 'none') {
      renderPreview();
      memoPreview.scrollTop = memoPreview.scrollHeight;
    }
    showToast(`已收集第 ${collectedCount} 条剪贴板内容`);
  }).catch((e) => console.error('listen clipboard-captured failed:', e));
}

if (typeof window.memoAPI.onFocusPage === 'function') {
  window.memoAPI.onFocusPage(async (targetIndex) => {
    if (document.body.classList.contains('note-unavailable')) return;
    const clamped = Number.isInteger(targetIndex)
      ? Math.max(0, Math.min(targetIndex, notePages.length - 1))
      : 0;
    if (clamped !== currentPageIndex) {
      await runPageAction(async () => {
        await flushPendingSave();
        currentPageIndex = clamped;
        loadPageContent();
      });
    }
  }).catch((e) => console.error('listen focus-page failed:', e));
}
