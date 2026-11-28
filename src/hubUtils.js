// Note Hub 纯函数模块：搜索匹配、摘要截断、关键词高亮分段与颜色过滤。
// UMD：供 src/hub.js 经 <script> 使用，tests/test-hub-search.js 直接 require。
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.HubUtils = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  function normalizeWhitespace(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function buildMatchSnippet(text, query, maxLen = 78) {
    const normalized = normalizeWhitespace(text);
    if (!normalized) return '';
    const q = normalizeWhitespace(query);
    if (!q) {
      return normalized.length > maxLen ? normalized.slice(0, maxLen) + '…' : normalized;
    }

    const idx = normalized.toLowerCase().indexOf(q.toLowerCase());
    if (idx === -1) {
      return normalized.length > maxLen ? normalized.slice(0, maxLen) + '…' : normalized;
    }

    const beforeChars = Math.max(0, Math.min(20, Math.floor((maxLen - q.length) / 3)));
    let start = Math.max(0, idx - beforeChars);
    const end = Math.min(normalized.length, start + maxLen);
    if (end === normalized.length) {
      start = Math.max(0, end - maxLen);
    }

    const prefix = start > 0 ? '…' : '';
    const suffix = end < normalized.length ? '…' : '';
    return prefix + normalized.slice(start, end) + suffix;
  }

  function splitHighlightParts(text, query) {
    const raw = String(text == null ? '' : text);
    const q = normalizeWhitespace(query);
    if (!raw || !q) {
      return raw ? [{ text: raw, matched: false }] : [];
    }

    const lowerRaw = raw.toLowerCase();
    const lowerQ = q.toLowerCase();
    const parts = [];
    let cursor = 0;

    while (cursor < raw.length) {
      const hit = lowerRaw.indexOf(lowerQ, cursor);
      if (hit === -1) {
        parts.push({ text: raw.slice(cursor), matched: false });
        break;
      }
      if (hit > cursor) {
        parts.push({ text: raw.slice(cursor, hit), matched: false });
      }
      parts.push({ text: raw.slice(hit, hit + q.length), matched: true });
      cursor = hit + q.length;
    }

    return parts;
  }

  function filterAndRankNotes(summaries, options = {}) {
    if (!Array.isArray(summaries)) return [];
    const query = normalizeWhitespace(options.query || '');
    const lowerQ = query.toLowerCase();
    const color = options.color && options.color !== 'all' ? String(options.color) : 'all';
    const skin = options.skin && options.skin !== 'all' ? String(options.skin) : 'all';
    const status = options.status && options.status !== 'all' ? String(options.status) : 'all';

    const results = [];
    for (const note of summaries) {
      if (!note) continue;
      if (color !== 'all' && note.color !== color) continue;
      if (skin !== 'all' && (note.skin || 'receipt') !== skin) continue;
      if (status === 'pinned' && !note.isPinned) continue;
      if (status === 'hidden' && Boolean(note.isOpen)) continue;
      if (status === 'tasks' && (note.totalTasks || 0) <= 0) continue;

      const pages = Array.isArray(note.pages) ? note.pages : [];
      const firstPage = pages[0] || { title: '', contentSnippet: '' };
      const primaryTitle = String(firstPage.title || '').trim() || '无标题便签';

      if (!lowerQ) {
        results.push({
          id: note.id,
          color: note.color || 'white',
          skin: note.skin || 'receipt',
          isPinned: Boolean(note.isPinned),
          isShaded: Boolean(note.isShaded),
          isOpen: Boolean(note.isOpen),
          pageCount: note.pageCount || pages.length || 1,
          updatedAt: note.updatedAt || null,
          doneTasks: note.doneTasks || 0,
          totalTasks: note.totalTasks || 0,
          title: primaryTitle,
          matchedPageTitle: '',
          snippet: buildMatchSnippet(firstPage.contentSnippet || '', '', 78),
          matchedPageIndex: 0
        });
        continue;
      }

      let matchedIndex = -1;
      let matchedPage = null;
      for (let i = 0; i < pages.length; i += 1) {
        const page = pages[i] || {};
        const pageTitle = String(page.title || '');
        const pageBody = String(page.contentSnippet || '');
        if (
          pageTitle.toLowerCase().includes(lowerQ) ||
          pageBody.toLowerCase().includes(lowerQ)
        ) {
          matchedIndex = i;
          matchedPage = page;
          break;
        }
      }

      if (matchedIndex === -1 || !matchedPage) continue;

      const matchedTitle = String(matchedPage.title || '').trim();
      results.push({
        id: note.id,
        color: note.color || 'white',
        skin: note.skin || 'receipt',
        isPinned: Boolean(note.isPinned),
        isShaded: Boolean(note.isShaded),
        isOpen: Boolean(note.isOpen),
        pageCount: note.pageCount || pages.length || 1,
        updatedAt: note.updatedAt || null,
        doneTasks: note.doneTasks || 0,
        totalTasks: note.totalTasks || 0,
        title: matchedIndex === 0 ? (matchedTitle || primaryTitle) : primaryTitle,
        matchedPageTitle: matchedIndex > 0 ? (matchedTitle || `第 ${matchedIndex + 1} 页`) : '',
        snippet: buildMatchSnippet(matchedPage.contentSnippet || '', query, 78),
        matchedPageIndex: matchedIndex
      });
    }

    return results;
  }

  return {
    normalizeWhitespace,
    buildMatchSnippet,
    splitHighlightParts,
    filterAndRankNotes
  };
}));
