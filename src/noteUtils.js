// 纯函数模块：便签判空 / 标题提取 / 行内 Markdown / id 生成 / 默认便签。
// UMD：Rust 迁移后仍由 renderer 经 <script> 以 window.NoteUtils 使用，JS 测试直接 require。
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.NoteUtils = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_NOTE_WIDTH = 300;
  const DEFAULT_NOTE_HEIGHT = 350;

  // 标题提取：只剥离开头的 Markdown 标记（标题 #、列表 -、复选框、强调 * _ `），
  // 保留日期/连字符词内部的 `-`（如 `2026-10-27 会议记录`）。
  // 整行仅由 Markdown 符号构成（如 `---`、`***`）视为无标题。
  // Rust 侧 src-tauri/src/store.rs::extract_title_from_text 与本实现逐例对齐，
  // 共享用例见 tests/test-title-extract.js 与 store.rs 测试。
  function extractTitleFromText(text, maxLen = 16) {
    if (!text) return '';
    const line = String(text).trim().split('\n')[0].trim();
    if (!line) return '';
    // 整行只有符号/空白 → 无有效标题
    if (!/[^\s#*`_\-]/.test(line)) return '';
    let s = line;
    for (let i = 0; i < 3; i += 1) {
      const next = s
        .replace(/^#+\s*/, '')       // ATX 标题
        .replace(/^[-*+]\s+/, '')    // 列表项
        .replace(/^\[[ xX]\]\s*/, '') // 待办复选框
        .replace(/^[*_`]+/, '')      // 前置强调/反引号
        .replace(/[\s*_`]+$/, '');   // 后置强调/空白
      if (next === s) break;
      s = next;
    }
    return s.trim().substring(0, maxLen);
  }

  function isNoteEmpty(note) {
    if (!note || !Array.isArray(note.pages) || note.pages.length === 0) {
      return true;
    }
    return note.pages.every((page) => {
      if (typeof page === 'string') {
        return page.trim() === '';
      }
      const title = (page.title || '').trim();
      const content = (page.content || '').trim();
      return title === '' && content === '';
    });
  }

  // Date.now() 同一毫秒可碰撞（如托盘双击连点），加随机后缀保证唯一。
  function makeNoteId() {
    return 'note-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  }

  const VALID_OPACITY_PRESETS = ['solid', 'translucent', 'frosted'];
  const VALID_SKINS = ['receipt', 'street', 'luggage', 'retro'];

  function normalizeOpacityPreset(preset) {
    return VALID_OPACITY_PRESETS.includes(preset) ? preset : 'solid';
  }

  function normalizeSkin(skin) {
    return VALID_SKINS.includes(skin) ? skin : 'receipt';
  }

  function createDefaultNote(id, pos) {
    const now = Date.now();
    return {
      id,
      pages: [{ title: '', content: '' }],
      currentPageIndex: 0,
      color: 'white',
      opacityPreset: 'solid',
      skin: 'receipt',
      x: pos.x,
      y: pos.y,
      width: DEFAULT_NOTE_WIDTH,
      height: DEFAULT_NOTE_HEIGHT,
      isPinned: false,
      createdAt: now,
      updatedAt: now,
      isShaded: false,
      expandedHeight: null
    };
  }

  // 页面动作串行化状态机：双击/连点时只有一个动作在执行。
  function createPageActionGuard() {
    let busy = false;
    return {
      get busy() {
        return busy;
      },
      begin() {
        if (busy) return false;
        busy = true;
        return true;
      },
      end() {
        busy = false;
      }
    };
  }

  // --- 行内 Markdown（粗体/斜体）---------------------------------------------
  //
  // 语法刻意保持很小：只处理 1..3 个连续 `*` 构成的强调；超过 3 个的星号串
  // 保持原样。一个 run 要么作为闭合标记（从最内层开始逐层关闭，且必须被完全
  // 消耗），要么作为开始标记；未闭合的开始标记在扫描结束后回退为字面文本。
  // 与旧的正则级联相比，`***text***` 产出的标签是平衡嵌套的。

  const EMPHASIS_OPEN = { 1: '<em>', 2: '<strong>', 3: '<strong><em>' };
  const EMPHASIS_CLOSE = { 1: '</em>', 2: '</strong>', 3: '</em></strong>' };

  function escapeHtml(unsafe) {
    return String(unsafe)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // 尝试以 runLen 个 `*` 关闭栈顶的强调层；只有 run 被“恰好用尽”时才成功。
  // 返回要输出的闭合标签，失败返回 null（调用方按字面文本处理）。
  function closeEmphasisFrames(open, runLen) {
    let remaining = runLen;
    let depth = 0;
    while (depth < open.length && open[open.length - 1 - depth].stars <= remaining) {
      remaining -= open[open.length - 1 - depth].stars;
      depth += 1;
    }
    if (depth === 0 || remaining !== 0) return null;
    let html = '';
    for (let k = 0; k < depth; k += 1) {
      html += EMPHASIS_CLOSE[open.pop().stars];
    }
    return html;
  }

  function renderEmphasis(escaped) {
    let out = '';
    const open = []; // { stars, pos, tags }
    let i = 0;
    while (i < escaped.length) {
      if (escaped[i] !== '*') {
        out += escaped[i];
        i += 1;
        continue;
      }
      let j = i;
      while (j < escaped.length && escaped[j] === '*') j += 1;
      const runLen = j - i;
      if (runLen <= 3) {
        const closed = closeEmphasisFrames(open, runLen);
        if (closed !== null) {
          out += closed;
        } else {
          open.push({ stars: runLen, pos: out.length, tags: EMPHASIS_OPEN[runLen] });
          out += EMPHASIS_OPEN[runLen];
        }
      } else {
        out += escaped.slice(i, j); // >3 个星号不参与语法，保持字面
      }
      i = j;
    }
    // 未闭合的强调层回退为字面星号（从后向前 splice，位置才不失效）。
    for (let k = open.length - 1; k >= 0; k -= 1) {
      const frame = open[k];
      out = out.slice(0, frame.pos) + '*'.repeat(frame.stars) + out.slice(frame.pos + frame.tags.length);
    }
    return out;
  }

  function renderStrikethrough(html) {
    return html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  }

  const TRAILING_URL_PUNCT_RE = /[.,;:!?'"}\])。，；：！？、”’」』】》〉）*~]+$/;

  function splitTrailingUrlPunctuation(candidate) {
    let url = candidate;
    let trailing = '';
    while (url.length > 0) {
      const last = url[url.length - 1];
      if (last === ')') {
        const opens = (url.match(/\(/g) || []).length;
        const closes = (url.match(/\)/g) || []).length;
        if (closes > opens) {
          url = url.slice(0, -1);
          trailing = last + trailing;
          continue;
        }
        break;
      }
      if (last === ']') {
        const opens = (url.match(/\[/g) || []).length;
        const closes = (url.match(/\]/g) || []).length;
        if (closes > opens) {
          url = url.slice(0, -1);
          trailing = last + trailing;
          continue;
        }
        break;
      }
      if (last === '}') {
        const opens = (url.match(/\{/g) || []).length;
        const closes = (url.match(/\}/g) || []).length;
        if (closes > opens) {
          url = url.slice(0, -1);
          trailing = last + trailing;
          continue;
        }
        break;
      }
      if (TRAILING_URL_PUNCT_RE.test(last)) {
        url = url.slice(0, -1);
        trailing = last + trailing;
        continue;
      }
      break;
    }
    return { url, trailing };
  }

  function formatSmartUrl(rawUrl) {
    const fullUrl = String(rawUrl || '');
    try {
      const u = new URL(fullUrl);
      const host = u.hostname.replace(/^www\./i, '');
      const parts = u.pathname.split('/').filter(Boolean);
      let tail = '';
      if (parts.length >= 2) {
        tail = parts.slice(-2).join('/');
      } else if (parts.length === 1) {
        tail = parts[0];
      } else if (u.search || u.hash) {
        tail = '?…';
      }
      if (tail.length > 18) {
        tail = tail.slice(0, 17) + '…';
      }
      return { host, tail, fullUrl };
    } catch {
      return { host: fullUrl.slice(0, 22), tail: '', fullUrl };
    }
  }

  function parseTimerSpec(spec, nowInput) {
    if (typeof spec !== 'string') return null;
    const cleaned = spec.trim().replace(/^@/, '');
    if (!cleaned) return null;

    const durMatch = cleaned.match(/^(\d+)([smh])$/);
    if (durMatch) {
      const amount = Number.parseInt(durMatch[1], 10);
      const unit = durMatch[2];
      const multiplier = unit === 's' ? 1 : unit === 'm' ? 60 : 3600;
      const totalSeconds = amount * multiplier;
      if (!Number.isSafeInteger(totalSeconds) || totalSeconds < 1 || totalSeconds > 86400) {
        return null;
      }
      return {
        kind: 'duration',
        spec: cleaned,
        totalSeconds
      };
    }

    const clockMatch = cleaned.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (clockMatch) {
      const hour = Number.parseInt(clockMatch[1], 10);
      const minute = Number.parseInt(clockMatch[2], 10);
      const now = nowInput instanceof Date ? nowInput : new Date();
      const target = new Date(now.getTime());
      target.setHours(hour, minute, 0, 0);
      if (target.getTime() <= now.getTime()) {
        target.setDate(target.getDate() + 1);
      }
      const totalSeconds = Math.max(1, Math.ceil((target.getTime() - now.getTime()) / 1000));
      return {
        kind: 'clock',
        spec: cleaned,
        totalSeconds,
        targetAt: target.getTime()
      };
    }

    return null;
  }

  function formatTimerSeconds(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    if (sec >= 3600) {
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  const INLINE_CODE_RE = /`([^`\n]+)`/g;
  const INLINE_URL_RE = /https?:\/\/[^\x00-\x20<>"'`\x7f-\uffff]+/g;
  const INLINE_TIMER_RE = /(^|[\s(（\[])@(\d+[smh]|(?:[01]?\d|2[0-3]):[0-5]\d)\b/g;

  function scanInlineTokens(rawText, handlers = {}) {
    const raw = String(rawText == null ? '' : rawText);
    const withCodePlaceholders = raw.replace(INLINE_CODE_RE, (full, code) => {
      if (typeof handlers.onCode === 'function') {
        return handlers.onCode(code, full);
      }
      return '\u0000CODE\u0000';
    });

    const withLinkPlaceholders = withCodePlaceholders.replace(
      INLINE_URL_RE,
      (match, offset, str) => {
        if (offset > 0 && /[A-Za-z0-9]/.test(str[offset - 1])) {
          return match;
        }
        const { url, trailing } = splitTrailingUrlPunctuation(match);
        const afterScheme = url.replace(/^https?:\/\//, '');
        if (!afterScheme || /^[:/?#.]/.test(afterScheme)) {
          return match;
        }
        if (typeof handlers.onUrl === 'function') {
          return handlers.onUrl(url, trailing, match);
        }
        return '\u0000URL\u0000' + trailing;
      }
    );

    return withLinkPlaceholders.replace(
      INLINE_TIMER_RE,
      (fullMatch, prefix, spec) => {
        if (typeof handlers.onTimer === 'function') {
          return handlers.onTimer(fullMatch, prefix, spec);
        }
        return fullMatch;
      }
    );
  }

  function extractInlineTimerOccurrences(text, nowInput) {
    const raw = text == null ? '' : String(text);
    if (!raw) return [];
    const lines = raw.split('\n');
    const specCounts = new Map();
    const occurrences = [];
    const nowDate = nowInput instanceof Date ? nowInput : new Date();

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      const isDoneTask = /^\s*-\s*\[[xX]\]/.test(line);
      scanInlineTokens(line, {
        onTimer: (fullMatch, _prefix, spec) => {
          const parsed = parseTimerSpec(spec, nowDate);
          if (!parsed) return fullMatch;
          const nth = specCounts.get(spec) || 0;
          specCounts.set(spec, nth + 1);
          occurrences.push({
            lineIndex,
            spec: parsed.spec,
            nth,
            occKey: `${parsed.spec}#${nth}`,
            parsed,
            isDoneTask
          });
          return fullMatch;
        }
      });
    }
    return occurrences;
  }

  function createTimerEntry(spec, parsed, nowMs = Date.now(), isDoneTask = false) {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const totalSec = parsed && Number.isFinite(parsed.totalSeconds) ? parsed.totalSeconds : 60;
    const kind = parsed && parsed.kind ? parsed.kind : 'duration';
    const baseRemaining = kind === 'clock' && parsed && parsed.targetAt
      ? Math.max(1, Math.ceil((parsed.targetAt - safeNow) / 1000))
      : totalSec;
    return {
      spec: parsed && parsed.spec ? parsed.spec : String(spec || ''),
      kind,
      totalSec,
      remainingSec: baseRemaining,
      deadlineMs: isDoneTask
        ? null
        : (kind === 'clock' && parsed && parsed.targetAt
          ? parsed.targetAt
          : safeNow + baseRemaining * 1000),
      targetAt: parsed && parsed.targetAt ? parsed.targetAt : null,
      state: isDoneTask ? 'paused' : 'running',
      pausedByTaskDone: Boolean(isDoneTask)
    };
  }

  function pauseTimerEntry(entry, nowMs = Date.now(), byTaskDone = false) {
    if (!entry) return entry;
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (entry.state === 'running' && Number.isFinite(entry.deadlineMs)) {
      entry.remainingSec = Math.max(0, Math.ceil((entry.deadlineMs - safeNow) / 1000));
    }
    entry.deadlineMs = null;
    if (byTaskDone && (entry.state === 'running' || entry.state === 'due')) {
      entry.pausedByTaskDone = true;
    }
    entry.state = 'paused';
    return entry;
  }

  function resumeTimerEntry(entry, nowMs = Date.now()) {
    if (!entry) return entry;
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (entry.kind === 'clock') {
      const fresh = parseTimerSpec(entry.spec, new Date(safeNow));
      if (fresh) {
        entry.totalSec = fresh.totalSeconds;
        entry.remainingSec = fresh.totalSeconds;
        entry.targetAt = fresh.targetAt || null;
        entry.deadlineMs = fresh.targetAt || (safeNow + fresh.totalSeconds * 1000);
      } else {
        entry.deadlineMs = safeNow + Math.max(1, entry.remainingSec || entry.totalSec || 1) * 1000;
      }
    } else {
      if ((entry.remainingSec || 0) <= 0) {
        entry.remainingSec = entry.totalSec;
      }
      entry.deadlineMs = safeNow + entry.remainingSec * 1000;
    }
    entry.pausedByTaskDone = false;
    entry.state = 'running';
    return entry;
  }

  function resetTimerEntry(entry, nowMs = Date.now()) {
    if (!entry) return entry;
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const fresh = parseTimerSpec(entry.spec, new Date(safeNow));
    if (fresh) {
      entry.totalSec = fresh.totalSeconds;
      entry.remainingSec = fresh.totalSeconds;
      entry.targetAt = fresh.targetAt || null;
    } else {
      entry.remainingSec = entry.totalSec;
    }
    entry.deadlineMs = null;
    entry.state = 'paused';
    entry.pausedByTaskDone = false;
    return entry;
  }

  function tickRunningTimers(timerMap, nowMs = Date.now()) {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    let changed = false;
    const newlyDue = [];
    if (!timerMap) return { changed, newlyDue };

    for (const [key, entry] of timerMap.entries()) {
      if (!entry || entry.state !== 'running') continue;
      if (!Number.isFinite(entry.deadlineMs)) {
        entry.deadlineMs = entry.kind === 'clock' && Number.isFinite(entry.targetAt)
          ? entry.targetAt
          : safeNow + Math.max(0, entry.remainingSec || 0) * 1000;
      }
      const nextRemaining = Math.max(0, Math.ceil((entry.deadlineMs - safeNow) / 1000));
      if (nextRemaining !== entry.remainingSec || nextRemaining <= 0) {
        entry.remainingSec = nextRemaining;
        changed = true;
      }
      if (nextRemaining <= 0) {
        entry.remainingSec = 0;
        entry.deadlineMs = null;
        entry.state = 'due';
        newlyDue.push({ key, entry });
        changed = true;
      }
    }
    return { changed, newlyDue };
  }

  function reconcilePageTimerMap(timerMap, pageId, text, nowMs = Date.now()) {
    if (!timerMap || !pageId) return [];
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const occurrences = extractInlineTimerOccurrences(text, new Date(safeNow));
    const prefix = `${pageId}:`;
    const seen = new Set();

    for (const occ of occurrences) {
      const storeKey = `${prefix}${occ.occKey}`;
      seen.add(storeKey);
      let entry = timerMap.get(storeKey);
      if (!entry) {
        entry = createTimerEntry(occ.spec, occ.parsed, safeNow, occ.isDoneTask);
        timerMap.set(storeKey, entry);
      } else if (occ.isDoneTask) {
        if (entry.state !== 'paused') {
          pauseTimerEntry(entry, safeNow, true);
        }
      } else if (entry.pausedByTaskDone) {
        resumeTimerEntry(entry, safeNow);
      }
    }

    for (const key of [...timerMap.keys()]) {
      if (key.startsWith(prefix) && !seen.has(key)) {
        timerMap.delete(key);
      }
    }
    return occurrences;
  }

  function parseMarkdownInline(text, options = {}) {
    const raw = String(text);
    const lineIndex = Number.isInteger(options.lineIndex) ? options.lineIndex : 0;
    const tokens = [];
    const putToken = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return '\u0000TOK' + idx + '\u0000';
    };

    const withTimerPlaceholders = scanInlineTokens(raw, {
      onCode: (code) => {
        const escaped = escapeHtml(code);
        return putToken(
          `<code class="inline-code p-code-chip" role="button" tabindex="0" data-copy="${escaped}" title="单击复制">` +
          `<span class="code-text">${escaped}</span><span class="copy-glyph" aria-hidden="true">⧉</span></code>`
        );
      },
      onUrl: (url, trailing) => {
        const info = formatSmartUrl(url);
        const escapedUrl = escapeHtml(url);
        const escapedHost = escapeHtml(info.host);
        const escapedTail = info.tail ? escapeHtml(info.tail) : '';
        return putToken(
          `<a class="preview-link p-link-pill" href="${escapedUrl}" data-url="${escapedUrl}" title="${escapedUrl}\n左键打开 · 右键复制链接">` +
          `<span class="p-link-icon" aria-hidden="true">↗</span>` +
          `<span class="p-link-text"><span class="p-link-domain">${escapedHost}</span>` +
          (escapedTail ? `<span class="p-link-sep">›</span><span class="p-link-path">${escapedTail}</span>` : '') +
          `</span></a>`
        ) + trailing;
      },
      onTimer: (fullMatch, prefix, spec) => {
        const parsed = parseTimerSpec(spec);
        if (!parsed) {
          return fullMatch;
        }
        const timerMeta = typeof options.renderTimer === 'function'
          ? options.renderTimer(spec, parsed, lineIndex)
          : null;
        const state = timerMeta && timerMeta.state ? timerMeta.state : 'running';
        const label = timerMeta && typeof timerMeta.label === 'string'
          ? timerMeta.label
          : formatTimerSeconds(parsed.totalSeconds);
        const escapedSpec = escapeHtml(spec);
        const rawKey = timerMeta && typeof timerMeta.key === 'string' && timerMeta.key
          ? timerMeta.key
          : `${lineIndex}:${spec}`;
        const timerKey = escapeHtml(rawKey);
        return prefix + putToken(
          `<button type="button" class="p-timer-pill" data-timer-key="${timerKey}" data-spec="${escapedSpec}" data-state="${escapeHtml(state)}" title="单击暂停/继续 · 双击重置">` +
          `<span class="timer-dot" aria-hidden="true"></span><span class="timer-label">${escapeHtml(label)}</span></button>`
        );
      }
    });

    // 4. HTML 转义 + 删除线 + 强调扫描器
    const rendered = renderStrikethrough(renderEmphasis(escapeHtml(withTimerPlaceholders)));
    if (tokens.length === 0) return rendered;

    // 5. 还原所有占位 Token
    return rendered.replace(/\u0000TOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)]);
  }

  const COMPLETED_TASK_LINE_RE = /^\s*-\s*\[[xX]\]/;

  function removeCompletedTasks(content) {
    const raw = content == null ? '' : String(content);
    if (!raw) return { content: '', removedCount: 0 };

    const lines = raw.split('\n');
    let removedCount = 0;
    const kept = [];

    for (const line of lines) {
      if (COMPLETED_TASK_LINE_RE.test(line)) {
        removedCount += 1;
      } else {
        kept.push(line);
      }
    }

    if (removedCount === 0) {
      return { content: raw, removedCount: 0 };
    }

    // 清理因移除产生的多余连续空行（连续 3 个以上空行压缩为 2 个，去除首尾纯空行）。
    const collapsed = [];
    let blankRun = 0;
    for (const line of kept) {
      if (line.trim() === '') {
        blankRun += 1;
        if (blankRun <= 2) {
          collapsed.push(line);
        }
      } else {
        blankRun = 0;
        collapsed.push(line);
      }
    }

    while (collapsed.length > 0 && collapsed[0].trim() === '') {
      collapsed.shift();
    }
    while (collapsed.length > 0 && collapsed[collapsed.length - 1].trim() === '') {
      collapsed.pop();
    }

    return {
      content: collapsed.join('\n'),
      removedCount
    };
  }

  const TASK_LINE_RE = /^\s*-\s*\[([ xX])\]/;

  function countTaskProgress(text) {
    const raw = text == null ? '' : String(text);
    if (!raw) return { done: 0, total: 0 };
    const lines = raw.split('\n');
    let total = 0;
    let done = 0;
    for (const line of lines) {
      const m = line.match(TASK_LINE_RE);
      if (m) {
        total += 1;
        if (m[1].toLowerCase() === 'x') done += 1;
      }
    }
    return { done, total };
  }

  function computeTaskRingMetrics(done, total, radius = 5.5) {
    const safeRadius = Number.isFinite(radius) && radius > 0 ? radius : 5.5;
    const circumference = 2 * Math.PI * safeRadius;
    const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
    if (safeTotal <= 0) {
      return {
        percent: 0,
        circumference,
        dashOffset: circumference,
        allDone: false
      };
    }
    const safeDone = Math.max(0, Math.min(Math.floor(Number(done) || 0), safeTotal));
    const percent = Math.round((safeDone / safeTotal) * 100);
    const dashOffset = circumference * (1 - safeDone / safeTotal);
    return {
      percent,
      circumference,
      dashOffset,
      allDone: safeDone === safeTotal
    };
  }

  function resolvePageTitle(page, fallback = '无标题') {
    const explicit = page && typeof page.title === 'string' ? page.title.trim() : '';
    if (explicit) return explicit;
    const extracted = extractTitleFromText(page && page.content ? page.content : '');
    return extracted || fallback;
  }

  function formatShadeTitle(page) {
    const title = resolvePageTitle(page, '无标题便签');
    const { done, total } = countTaskProgress(page && page.content ? page.content : '');
    const label = total > 0 ? `${title} (${done}/${total})` : title;
    return { title, done, total, label };
  }

  function deletePageAt(pages, index) {
    if (!Array.isArray(pages) || pages.length <= 1) return null;
    if (!Number.isInteger(index) || index < 0 || index >= pages.length) return null;
    const target = pages[index];
    const nextPages = pages.slice(0, index).concat(pages.slice(index + 1));
    const nextIndex = Math.min(index, nextPages.length - 1);
    return {
      pages: nextPages,
      currentPageIndex: nextIndex,
      deleted: {
        page: {
          title: (target && target.title) || '',
          content: (target && target.content) || ''
        },
        index
      }
    };
  }

  function restoreDeletedPage(pages, deleted) {
    if (!Array.isArray(pages) || !deleted || !deleted.page) return null;
    const rawIndex = Number.isInteger(deleted.index) ? deleted.index : 0;
    const insertAt = Math.min(Math.max(0, rawIndex), pages.length);
    const nextPages = pages.slice();
    nextPages.splice(insertAt, 0, {
      title: deleted.page.title || '',
      content: deleted.page.content || ''
    });
    return {
      pages: nextPages,
      currentPageIndex: insertAt
    };
  }

  function reorderPages(pages, currentIndex, fromIndex, toIndex) {
    if (!Array.isArray(pages)) {
      return { pages: [], currentPageIndex: 0 };
    }
    const nextPages = pages.slice();
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      fromIndex >= nextPages.length ||
      toIndex < 0 ||
      toIndex >= nextPages.length ||
      fromIndex === toIndex
    ) {
      return {
        pages: nextPages,
        currentPageIndex: currentIndex
      };
    }

    const [moved] = nextPages.splice(fromIndex, 1);
    nextPages.splice(toIndex, 0, moved);

    let nextCurrentIndex = currentIndex;
    if (Number.isInteger(currentIndex)) {
      if (currentIndex === fromIndex) {
        nextCurrentIndex = toIndex;
      } else if (fromIndex < toIndex && currentIndex > fromIndex && currentIndex <= toIndex) {
        nextCurrentIndex = currentIndex - 1;
      } else if (fromIndex > toIndex && currentIndex >= toIndex && currentIndex < fromIndex) {
        nextCurrentIndex = currentIndex + 1;
      }
    }

    return {
      pages: nextPages,
      currentPageIndex: nextCurrentIndex
    };
  }

  function appendCollectedClip(existingContent, clipText) {
    const rawExisting = existingContent == null ? '' : String(existingContent);
    const normalizedClip = clipText == null ? '' : String(clipText).replace(/\r\n?/g, '\n').trim();
    if (!normalizedClip) {
      return { content: rawExisting, appendedLineIndex: -1 };
    }

    const cleanLines = normalizedClip
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (cleanLines.length === 0) {
      return { content: rawExisting, appendedLineIndex: -1 };
    }

    const hasChecklist = /^\s*-\s*\[[ xX]\]/m.test(rawExisting);
    const base = rawExisting.replace(/\s+$/, '');

    if (hasChecklist) {
      const entryLine = `- [ ] ${cleanLines.join(' ')}`;
      if (!base) {
        return { content: entryLine, appendedLineIndex: 0 };
      }
      const nextContent = `${base}\n${entryLine}`;
      return {
        content: nextContent,
        appendedLineIndex: base.split('\n').length
      };
    }

    const formattedClip = cleanLines.join('\n');
    if (!base) {
      return { content: formattedClip, appendedLineIndex: 0 };
    }

    const baseLines = base.split('\n');
    const lastLine = baseLines[baseLines.length - 1] || '';
    if (cleanLines.length === 1 && /^\s*[-*+]\s+/.test(lastLine)) {
      return {
        content: `${base}\n- ${cleanLines[0]}`,
        appendedLineIndex: baseLines.length
      };
    }

    const separator = cleanLines.length > 1 ? '\n\n' : '\n';
    const nextContent = `${base}${separator}${formattedClip}`;
    return {
      content: nextContent,
      appendedLineIndex: baseLines.length + (separator === '\n\n' ? 1 : 0)
    };
  }

  return {
    DEFAULT_NOTE_WIDTH,
    DEFAULT_NOTE_HEIGHT,
    VALID_OPACITY_PRESETS,
    VALID_SKINS,
    normalizeOpacityPreset,
    normalizeSkin,
    extractTitleFromText,
    isNoteEmpty,
    makeNoteId,
    createDefaultNote,
    createPageActionGuard,
    escapeHtml,
    formatSmartUrl,
    parseTimerSpec,
    formatTimerSeconds,
    extractInlineTimerOccurrences,
    createTimerEntry,
    pauseTimerEntry,
    resumeTimerEntry,
    resetTimerEntry,
    tickRunningTimers,
    reconcilePageTimerMap,
    parseMarkdownInline,
    removeCompletedTasks,
    countTaskProgress,
    computeTaskRingMetrics,
    resolvePageTitle,
    formatShadeTitle,
    deletePageAt,
    restoreDeletedPage,
    reorderPages,
    appendCollectedClip
  };
}));
