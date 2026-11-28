(function () {
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || !tauri.event) {
    throw new Error('Tauri global API is unavailable');
  }
  const invoke = tauri.core.invoke;
  const HubUtils = window.HubUtils;

  const searchInput = document.getElementById('hubSearchInput');
  const clearBtn = document.getElementById('hubClearBtn');
  const themeBtn = document.getElementById('hubThemeBtn');
  const newNoteBtn = document.getElementById('hubNewNoteBtn');
  const closeBtn = document.getElementById('hubCloseBtn');
  const statusFilters = document.getElementById('hubStatusFilters');
  const colorFilters = document.getElementById('hubColorFilters');
  const skinSwitcher = document.getElementById('hubSkinSwitcher');
  const countText = document.getElementById('hubCountText');
  const hubList = document.getElementById('hubList');
  const emptyState = document.getElementById('hubEmptyState');
  const emptyMsg = document.getElementById('hubEmptyMsg');
  const emptyActionBtn = document.getElementById('hubEmptyActionBtn');

  const HUB_THEME_STORAGE_KEY = 'miaomemo-hub-theme';
  const VALID_SKINS = ['receipt', 'street', 'luggage', 'retro'];
  const SKIN_PILL_LABELS = {
    receipt: '小票',
    street: '磁带',
    luggage: '吊牌',
    retro: '像素'
  };
  const darkSchemeQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  let allSummaries = [];
  let filteredItems = [];
  let activeColor = 'all';
  let activeStatus = 'all';
  let sessionManualSkin = false;
  let hasExplicitSkin = false;
  let activeHubSkin = 'receipt';
  let selectedIndex = 0;
  let confirmDeleteId = null;
  let searchSeq = 0;

  function normalizeHubSkin(skin) {
    return VALID_SKINS.includes(skin) ? skin : 'receipt';
  }

  function readUrlHubSkin() {
    try {
      const param = new URLSearchParams(window.location.search).get('skin');
      if (VALID_SKINS.includes(param)) return param;
    } catch {
      // Ignore URL parsing errors
    }
    return null;
  }

  const initialUrlSkin = readUrlHubSkin();
  if (initialUrlSkin) {
    hasExplicitSkin = true;
    activeHubSkin = initialUrlSkin;
  }

  function applyHubSkin(skin) {
    const normalized = normalizeHubSkin(skin);
    activeHubSkin = normalized;
    [...document.body.classList]
      .filter((c) => c.startsWith('hub-skin-'))
      .forEach((c) => document.body.classList.remove(c));
    document.body.classList.add(`hub-skin-${normalized}`);

    if (skinSwitcher) {
      skinSwitcher.querySelectorAll('button[data-hub-skin]').forEach((btn) => {
        const isSelected = btn.getAttribute('data-hub-skin') === normalized;
        btn.classList.toggle('active', isSelected);
        btn.setAttribute('aria-pressed', String(isSelected));
      });
    }
  }

  function resolveMostRecentNoteSkin(summaries) {
    if (!Array.isArray(summaries) || summaries.length === 0) return 'receipt';
    let best = summaries[0];
    let bestTime = typeof best?.updatedAt === 'number' ? best.updatedAt : -1;
    for (const item of summaries) {
      if (!item) continue;
      const t = typeof item.updatedAt === 'number' ? item.updatedAt : -1;
      if (t > bestTime) {
        best = item;
        bestTime = t;
      }
    }
    return normalizeHubSkin(best && best.skin);
  }

  function resolveHubTheme() {
    try {
      const saved = window.localStorage.getItem(HUB_THEME_STORAGE_KEY);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {
      // Ignore storage access errors
    }
    return darkSchemeQuery && darkSchemeQuery.matches ? 'dark' : 'light';
  }

  function applyHubTheme(theme) {
    const isDark = theme === 'dark';
    document.body.classList.toggle('hub-dark', isDark);
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', String(isDark));
      themeBtn.title = isDark ? '切换为浅色外观' : '切换为深色外观';
    }
  }

  applyHubTheme(resolveHubTheme());
  applyHubSkin(activeHubSkin);

  if (darkSchemeQuery && typeof darkSchemeQuery.addEventListener === 'function') {
    darkSchemeQuery.addEventListener('change', (e) => {
      try {
        const saved = window.localStorage.getItem(HUB_THEME_STORAGE_KEY);
        if (saved === 'dark' || saved === 'light') return;
      } catch {
        // Ignore storage access errors
      }
      applyHubTheme(e.matches ? 'dark' : 'light');
    });
  }

  function formatUpdatedTime(ts) {
    if (!ts) return '';
    const diffMs = Date.now() - ts;
    if (diffMs < 60_000) return '刚刚';
    if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
    const date = new Date(ts);
    const now = new Date();
    if (
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate()
    ) {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function appendHighlightedText(container, text, query) {
    const parts = HubUtils.splitHighlightParts(text, query);
    for (const part of parts) {
      if (part.matched) {
        const mark = document.createElement('mark');
        mark.className = 'hub-highlight';
        mark.textContent = part.text;
        container.appendChild(mark);
      } else {
        container.appendChild(document.createTextNode(part.text));
      }
    }
  }

  async function refreshNotes() {
    const reqSeq = ++searchSeq;
    const query = searchInput ? searchInput.value : '';
    try {
      const results = await invoke('hub_search_notes', { query });
      if (reqSeq !== searchSeq) return;
      allSummaries = Array.isArray(results) ? results : [];
      if (!sessionManualSkin && !hasExplicitSkin && query.trim() === '' && allSummaries.length > 0) {
        applyHubSkin(resolveMostRecentNoteSkin(allSummaries));
      }
      render();
    } catch (e) {
      if (reqSeq === searchSeq) {
        console.error('hub_search_notes failed:', e);
      }
    }
  }

  function render() {
    const query = searchInput.value;
    clearBtn.hidden = query.length === 0;
    filteredItems = HubUtils.filterAndRankNotes(allSummaries, {
      query,
      color: activeColor,
      status: activeStatus
    });

    if (filteredItems.length === 0) {
      selectedIndex = -1;
    } else if (selectedIndex < 0 || selectedIndex >= filteredItems.length) {
      selectedIndex = 0;
    }

    countText.textContent = `${filteredItems.length} 条`;
    hubList.textContent = '';

    if (filteredItems.length === 0) {
      emptyState.hidden = false;
      const trimmed = query.trim();
      if (trimmed) {
        emptyMsg.textContent = `未找到匹配“${trimmed}”的便签`;
        emptyActionBtn.textContent = `用「${trimmed.slice(0, 14)}」新建便签`;
      } else {
        emptyMsg.textContent = activeColor === 'all' ? '暂无便签' : '该颜色下暂无便签';
        emptyActionBtn.textContent = '新建便签';
      }
      return;
    }

    emptyState.hidden = true;
    filteredItems.forEach((item, index) => {
      const card = document.createElement('div');
      card.className = 'hub-card';
      card.setAttribute('role', 'listitem');
      card.setAttribute('data-color', item.color);
      const itemSkin = item.skin || 'receipt';
      card.setAttribute('data-skin', itemSkin);
      if (index === selectedIndex) {
        card.classList.add('selected');
        card.setAttribute('aria-current', 'true');
      }
      if (confirmDeleteId === item.id) card.classList.add('confirming');

      const topRow = document.createElement('div');
      topRow.className = 'hub-card-top';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'hub-card-title-group';

      const seqBadge = document.createElement('span');
      seqBadge.className = 'hub-card-seq';
      seqBadge.setAttribute('aria-hidden', 'true');
      seqBadge.textContent = `#${String(index + 1).padStart(2, '0')}`;
      titleGroup.appendChild(seqBadge);

      if (item.isPinned) {
        const pin = document.createElement('span');
        pin.className = 'hub-pin-badge';
        pin.title = '已置顶';
        pin.innerHTML =
          '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M15 4h-6l-.7 5.3L5 12v1.6h6.4V20l.6.6.6-.6v-6.4H19V12l-3.3-2.7L15 4z"/></svg>';
        titleGroup.appendChild(pin);
      }

      const titleEl = document.createElement('span');
      titleEl.className = 'hub-card-title';
      appendHighlightedText(titleEl, item.title, query);
      titleGroup.appendChild(titleEl);

      const skinPill = document.createElement('span');
      skinPill.className = 'hub-pill hub-pill-skin';
      skinPill.textContent = SKIN_PILL_LABELS[itemSkin] || '小票';
      titleGroup.appendChild(skinPill);

      if (item.matchedPageIndex > 0) {
        const matchPill = document.createElement('span');
        matchPill.className = 'hub-pill hub-pill-match';
        matchPill.textContent = `第 ${item.matchedPageIndex + 1} 页`;
        titleGroup.appendChild(matchPill);
      } else if (item.pageCount > 1) {
        const pagePill = document.createElement('span');
        pagePill.className = 'hub-pill';
        pagePill.textContent = `${item.pageCount} 页`;
        titleGroup.appendChild(pagePill);
      }

      if (!item.isOpen) {
        const hiddenPill = document.createElement('span');
        hiddenPill.className = 'hub-pill hub-pill-hidden';
        hiddenPill.textContent = '已隐藏';
        titleGroup.appendChild(hiddenPill);
      }

      if (item.isShaded) {
        const shadedPill = document.createElement('span');
        shadedPill.className = 'hub-pill';
        shadedPill.textContent = '已卷起';
        titleGroup.appendChild(shadedPill);
      }

      const actions = document.createElement('div');
      actions.className = 'hub-card-actions';

      if (confirmDeleteId === item.id) {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'hub-card-btn hub-card-btn-confirm';
        confirmBtn.textContent = '确认删除';
        confirmBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void deleteNoteFromHub(item.id);
        });

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'hub-card-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          confirmDeleteId = null;
          render();
        });

        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
      } else {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'hub-card-btn hub-card-btn-open';
        openBtn.textContent = '打开';
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void openNoteFromHub(item.id, item.matchedPageIndex);
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'hub-card-btn hub-card-btn-del';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          confirmDeleteId = item.id;
          render();
        });

        actions.appendChild(openBtn);
        actions.appendChild(delBtn);
      }

      topRow.appendChild(titleGroup);
      topRow.appendChild(actions);

      const bottomRow = document.createElement('div');
      bottomRow.className = 'hub-card-bottom';

      const snippetEl = document.createElement('span');
      snippetEl.className = 'hub-card-snippet';
      if (item.snippet) {
        appendHighlightedText(snippetEl, item.snippet, query);
      } else {
        snippetEl.classList.add('empty');
        snippetEl.textContent = '空白便签';
      }

      const meta = document.createElement('div');
      meta.className = 'hub-card-meta';

      if (item.totalTasks > 0) {
        const taskPill = document.createElement('span');
        taskPill.className = 'hub-pill hub-pill-tasks' + (item.doneTasks === item.totalTasks ? ' all-done' : '');
        taskPill.textContent = `${item.doneTasks}/${item.totalTasks}`;
        meta.appendChild(taskPill);
      }

      const timeStr = formatUpdatedTime(item.updatedAt);
      if (timeStr) {
        const timeEl = document.createElement('span');
        timeEl.className = 'hub-time';
        timeEl.textContent = timeStr;
        meta.appendChild(timeEl);
      }

      bottomRow.appendChild(snippetEl);
      bottomRow.appendChild(meta);

      card.appendChild(topRow);
      card.appendChild(bottomRow);

      card.addEventListener('mouseenter', () => {
        if (selectedIndex !== index) {
          selectedIndex = index;
          updateSelectionHighlight();
        }
      });
      card.addEventListener('click', () => {
        void openNoteFromHub(item.id, item.matchedPageIndex);
      });

      hubList.appendChild(card);
    });
  }

  function updateSelectionHighlight() {
    const cards = hubList.querySelectorAll('.hub-card');
    cards.forEach((card, idx) => {
      const isSel = idx === selectedIndex;
      card.classList.toggle('selected', isSel);
      if (isSel) {
        card.setAttribute('aria-current', 'true');
      } else {
        card.removeAttribute('aria-current');
      }
    });
  }

  function scrollSelectedIntoView() {
    const cards = hubList.querySelectorAll('.hub-card');
    if (selectedIndex >= 0 && cards[selectedIndex]) {
      cards[selectedIndex].scrollIntoView({ block: 'nearest' });
    }
  }

  async function openNoteFromHub(noteId, pageIndex) {
    confirmDeleteId = null;
    try {
      await invoke('hub_open_note', { noteId, pageIndex });
    } catch (e) {
      console.error('hub_open_note failed:', e);
    }
  }

  async function deleteNoteFromHub(noteId) {
    confirmDeleteId = null;
    try {
      await invoke('hub_delete_note', { noteId });
      await refreshNotes();
    } catch (e) {
      console.error('hub_delete_note failed:', e);
    }
  }

  async function createNoteFromHub(initialTitle) {
    confirmDeleteId = null;
    try {
      await invoke('hub_create_note', {
        title: initialTitle || null,
        color: activeColor !== 'all' ? activeColor : null,
        skin: activeHubSkin
      });
    } catch (e) {
      console.error('hub_create_note failed:', e);
    }
  }

  function hideHub() {
    confirmDeleteId = null;
    void invoke('hub_hide').catch((e) => console.error('hub_hide failed:', e));
  }

  function focusSearch() {
    searchInput.focus();
    searchInput.select();
  }

  searchInput.addEventListener('input', () => {
    confirmDeleteId = null;
    selectedIndex = 0;
    render();
    void refreshNotes();
  });

  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    confirmDeleteId = null;
    selectedIndex = 0;
    render();
    void refreshNotes();
    searchInput.focus();
  });

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const nextTheme = document.body.classList.contains('hub-dark') ? 'light' : 'dark';
      applyHubTheme(nextTheme);
      try {
        window.localStorage.setItem(HUB_THEME_STORAGE_KEY, nextTheme);
      } catch {
        // Ignore storage access errors
      }
      searchInput.focus();
    });
  }

  newNoteBtn.addEventListener('click', () => {
    void createNoteFromHub('');
  });

  closeBtn.addEventListener('click', hideHub);

  emptyActionBtn.addEventListener('click', () => {
    void createNoteFromHub(searchInput.value.trim());
  });

  if (statusFilters) {
    statusFilters.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-status]');
      if (!btn) return;
      activeStatus = btn.getAttribute('data-status') || 'all';
      statusFilters.querySelectorAll('button[data-status]').forEach((el) => {
        const active = el.getAttribute('data-status') === activeStatus;
        el.classList.toggle('active', active);
        el.setAttribute('aria-pressed', String(active));
      });
      confirmDeleteId = null;
      selectedIndex = 0;
      render();
      searchInput.focus();
    });
  }

  colorFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-color]');
    if (!btn) return;
    activeColor = btn.getAttribute('data-color') || 'all';
    colorFilters.querySelectorAll('button[data-color]').forEach((el) => {
      const active = el.getAttribute('data-color') === activeColor;
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', String(active));
    });
    confirmDeleteId = null;
    selectedIndex = 0;
    render();
    searchInput.focus();
  });

  if (skinSwitcher) {
    skinSwitcher.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-hub-skin]');
      if (!btn) return;
      const targetSkin = normalizeHubSkin(btn.getAttribute('data-hub-skin'));
      sessionManualSkin = true;
      hasExplicitSkin = true;
      applyHubSkin(targetSkin);
      searchInput.focus();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (confirmDeleteId) {
        confirmDeleteId = null;
        render();
        return;
      }
      hideHub();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredItems.length > 0) {
        selectedIndex = (selectedIndex + 1) % filteredItems.length;
        updateSelectionHighlight();
        scrollSelectedIntoView();
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredItems.length > 0) {
        selectedIndex = (selectedIndex - 1 + filteredItems.length) % filteredItems.length;
        updateSelectionHighlight();
        scrollSelectedIntoView();
      }
      return;
    }
    if (e.key === 'Enter') {
      if (document.activeElement && document.activeElement.tagName === 'BUTTON') {
        return;
      }
      e.preventDefault();
      if (selectedIndex >= 0 && filteredItems[selectedIndex]) {
        const item = filteredItems[selectedIndex];
        void openNoteFromHub(item.id, item.matchedPageIndex);
      } else if (searchInput.value.trim()) {
        void createNoteFromHub(searchInput.value.trim());
      }
    }
  });

  tauri.event.listen('miao-hub-shown', (event) => {
    confirmDeleteId = null;
    sessionManualSkin = false;
    const payloadSkin = event && event.payload && event.payload.skin;
    if (VALID_SKINS.includes(payloadSkin)) {
      hasExplicitSkin = true;
      applyHubSkin(payloadSkin);
    } else {
      hasExplicitSkin = false;
    }
    void refreshNotes();
    focusSearch();
  }).catch((e) => console.error('listen miao-hub-shown failed:', e));

  window.addEventListener('focus', () => {
    void refreshNotes();
    focusSearch();
  });

  document.addEventListener('DOMContentLoaded', () => {
    void refreshNotes();
    focusSearch();
  });
}());
