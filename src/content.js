/**
 * content.js — DOM interceptor + PII review UI.
 *
 * Flow:
 *  1. As the user types, PII is highlighted in real-time via an overlay.
 *  2. On submit (Enter / Send button), one popup per match asks Replace / Skip / Cancel.
 *  3. Confirmed replacements are applied, map is persisted, message is sent.
 */

(async () => {

  // ─── Bootstrap ───────────────────────────────────────────────────────────

  // Inject IBM Plex Mono from Google Fonts into the host page
  if (!document.getElementById('ophus-font')) {
    const link = document.createElement('link');
    link.id = 'ophus-font';
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&display=swap';
    document.head.appendChild(link);
  }

  const MONO = "'IBM Plex Mono', 'Courier New', monospace";

  const { detect, applyMatches } = await import(chrome.runtime.getURL('src/obfuscator.js'));

  let enabled = true;
  try {
    const s = await storageGet('ophus_enabled');
    if (typeof s === 'boolean') enabled = s;
  } catch (_) {}

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'toggle') enabled = msg.enabled;
  });

  // ─── Storage (proxied through background worker) ──────────────────────────

  function isContextValid() {
    try { return !!chrome.runtime?.id; } catch (_) { return false; }
  }

  function storageGet(key) {
    if (!isContextValid()) return Promise.resolve(null);
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ action: 'storage_get', key }, result => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(result?.[key] ?? null);
        });
      } catch (_) { resolve(null); }
    });
  }

  function storageSet(data) {
    if (!isContextValid()) return Promise.resolve();
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ action: 'storage_set', data }, () => {
          if (chrome.runtime.lastError) { /* ignore */ }
          resolve();
        });
      } catch (_) { resolve(); }
    });
  }

  // ─── Site config ─────────────────────────────────────────────────────────

  const SITE_CONFIGS = {
    'chatgpt.com': {
      inputSelectors:  ['#prompt-textarea'],
      submitSelectors: ['button[data-testid="send-button"]'],
    },
    'claude.ai': {
      inputSelectors: [
        'div[contenteditable="true"].ProseMirror',
        '[data-testid="composer-input"]',
        'div[contenteditable="true"][data-placeholder]',
      ],
      submitSelectors: [
        'button[aria-label="Send Message"]',
        'button[aria-label="Send message"]',
      ],
    },
  };

  const config = Object.entries(SITE_CONFIGS)
    .find(([host]) => window.location.hostname.includes(host))?.[1];

  if (!config) return;

  // ─── Status badge ─────────────────────────────────────────────────────────
  // Small indicator in the bottom-right so you can confirm the extension is active.

  const badge = document.createElement('div');
  badge.style.cssText = `
    position: fixed; bottom: 16px; right: 16px;
    background: rgba(17,24,39,0.85); color: #fff;
    padding: 5px 10px; border-radius: 20px;
    font: 500 11px/1 -apple-system, sans-serif;
    z-index: 2147483647; display: flex; align-items: center; gap: 6px;
    pointer-events: none; backdrop-filter: blur(4px);
  `;
  badge.innerHTML = `<span id="ophus-dot" style="width:7px;height:7px;border-radius:50%;background:#6b7280;display:inline-block;flex-shrink:0"></span><span id="ophus-label">Ophus — searching…</span>`;
  document.body.appendChild(badge);

  function setBadge(color, label) {
    document.getElementById('ophus-dot').style.background = color;
    document.getElementById('ophus-label').textContent = label;
  }

  // ─── DOM helpers ─────────────────────────────────────────────────────────

  function queryFirst(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function readText(el) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value;
    return el.textContent ?? '';
  }

  function writeText(el, text) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (nativeSetter) nativeSetter.call(el, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    } else {
      el.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
    }
  }

  /**
   * Returns a Range for characters [start, end) inside containerEl's text nodes.
   * Positions are textContent offsets — same space detect() operates in.
   */
  function getRangeForMatch(containerEl, start, end) {
    const walker = document.createTreeWalker(containerEl, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let charCount = 0;
    let startSet = false;
    let node;

    while ((node = walker.nextNode()) !== null) {
      const len = node.nodeValue.length;
      if (!startSet && charCount + len > start) {
        range.setStart(node, start - charCount);
        startSet = true;
      }
      if (startSet && charCount + len >= end) {
        range.setEnd(node, end - charCount);
        return range;
      }
      charCount += len;
    }
    return startSet ? range : null;
  }

  // ─── Real-time highlight overlay ─────────────────────────────────────────

  let highlightLayer = null;
  let highlightDebounce = null;

  function getOrCreateLayer() {
    if (!highlightLayer || !document.body.contains(highlightLayer)) {
      highlightLayer = document.createElement('div');
      highlightLayer.id = 'ophus-highlights';
      highlightLayer.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;z-index:2147483646;';
      document.body.appendChild(highlightLayer);
    }
    return highlightLayer;
  }

  function clearHighlights() {
    getOrCreateLayer().innerHTML = '';
  }

  function drawHighlights(inputEl) {
    const layer = getOrCreateLayer();
    layer.innerHTML = '';

    if (!enabled) return;

    const text = readText(inputEl);
    if (!text.trim()) {
      setBadge('#22c55e', 'Ophus — ready');
      return;
    }

    const matches = detect(text);
    if (matches.length === 0) {
      setBadge('#22c55e', 'Ophus — ready');
      return;
    }

    setBadge('#f59e0b', `Ophus — ${matches.length} item${matches.length > 1 ? 's' : ''} detected`);

    for (const match of matches) {
      const range = getRangeForMatch(inputEl, match.start, match.end);
      if (!range) continue;

      // getBoundingClientRect() can return zero-size for collapsed or offscreen ranges
      const rects = Array.from(range.getClientRects());
      if (rects.length === 0) continue;

      for (const rect of rects) {
        if (rect.width === 0) continue;
        const box = document.createElement('div');
        box.title = `${match.type}: ${match.original} → ${match.token}`;
        box.style.cssText = `
          position: fixed;
          left: ${rect.left - 1}px;
          top: ${rect.top}px;
          width: ${rect.width + 2}px;
          height: ${rect.height}px;
          background: rgba(251, 191, 36, 0.35);
          border-bottom: 2px solid rgba(217, 119, 6, 0.9);
          border-radius: 2px 2px 0 0;
          box-sizing: border-box;
        `;
        layer.appendChild(box);
      }
    }
  }

  function scheduleHighlightUpdate(inputEl) {
    clearTimeout(highlightDebounce);
    highlightDebounce = setTimeout(() => drawHighlights(inputEl), 150);
  }

  // ─── Popup + confirm UI ───────────────────────────────────────────────────

  const Z = '2147483647';

  function showPopup(rect, match, remaining) {
    return new Promise(resolve => {
      const popup = document.createElement('div');
      popup.style.cssText = `
        position: fixed;
        background: #0f172a;
        border: 1px solid #1e293b;
        border-radius: 10px;
        padding: 14px 16px;
        box-shadow: 0 8px 32px rgba(0,0,0,0.45);
        font-family: ${MONO};
        font-size: 12px;
        line-height: 1.6;
        z-index: ${Z};
        min-width: 260px;
        max-width: 340px;
        color: #e2e8f0;
      `;

      const moreLabel = remaining > 1
        ? `<span style="color:#475569;margin-left:8px">${remaining} to review</span>` : '';

      popup.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
          <span style="font-size:14px">🔒</span>
          <span style="color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:.08em">${match.type}</span>
          ${moreLabel}
        </div>
        <div style="background:#1e293b;border-radius:6px;padding:8px 10px;margin-bottom:12px;word-break:break-all">
          <div><span style="color:#475569">detected  </span><span style="color:#fbbf24">${escapeHtml(match.original)}</span></div>
          <div><span style="color:#475569">token     </span><span style="color:#60a5fa">${match.token}</span></div>
        </div>
        <div style="display:flex;gap:8px">
          <button data-a="replace"    style="flex:1;padding:7px 0;background:#2563eb;color:#fff;border:none;border-radius:6px;cursor:pointer;font-family:${MONO};font-size:12px;font-weight:500">Replace</button>
          <button data-a="replaceAll" style="flex:1;padding:7px 0;background:#1d4ed8;color:#93c5fd;border:1px solid #2563eb;border-radius:6px;cursor:pointer;font-family:${MONO};font-size:12px">Replace all</button>
          <button data-a="skip"       style="flex:1;padding:7px 0;background:#1e293b;color:#94a3b8;border:1px solid #334155;border-radius:6px;cursor:pointer;font-family:${MONO};font-size:12px">Skip</button>
        </div>
      `;

      document.body.appendChild(popup);

      const ph = popup.offsetHeight;
      const top = rect.top >= ph + 12 ? rect.top - ph - 8 : rect.bottom + 8;
      let left = rect.left + (rect.width - popup.offsetWidth) / 2;
      left = Math.max(8, Math.min(left, window.innerWidth - popup.offsetWidth - 8));
      popup.style.top = `${top}px`;
      popup.style.left = `${left}px`;

      function finish(result) { popup.remove(); resolve(result); }
      popup.addEventListener('click', e => {
        const a = e.target.closest('[data-a]')?.dataset.a;
        if (a === 'replace')    finish('replace');
        if (a === 'replaceAll') finish('replaceAll');
        if (a === 'skip')       finish('skip');
      });
    });
  }

  function escapeHtml(str) {
    return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  /**
   * Walk through matches one by one showing the popup.
   * "Replace all" auto-confirms every future match with the same original value.
   * Returns confirmed matches, or null if the user cancelled (no skip = send anyway).
   */
  async function reviewMatches(inputEl, matches) {
    const confirmed = [];
    const autoReplace = new Set(); // original values the user said "replace all" for

    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];

      if (autoReplace.has(match.original)) {
        confirmed.push(match);
        continue;
      }

      const range = getRangeForMatch(inputEl, match.start, match.end);
      range?.startContainer.parentElement?.scrollIntoView?.({ block: 'nearest' });

      const rect = range
        ? (() => { const r = range.getBoundingClientRect(); return r.width ? r : inputEl.getBoundingClientRect(); })()
        : inputEl.getBoundingClientRect();

      const result = await showPopup(rect, match, matches.length - i);

      if (result === 'replace') {
        confirmed.push(match);
      } else if (result === 'replaceAll') {
        autoReplace.add(match.original);
        confirmed.push(match);
      }
      // 'skip' → do nothing, send original value through
    }
    return confirmed;
  }

  // ─── System note ─────────────────────────────────────────────────────────

  const TYPE_LABELS = {
    DNI:   'Spanish DNI (national ID number)',
    NIE:   'Spanish NIE (foreign resident ID)',
    CIF:   'Spanish CIF (company tax ID)',
    IBAN:  'Spanish IBAN (bank account number)',
    CARD:  'credit card number',
    PHONE: 'phone number',
    EMAIL: 'email address',
  };

  /** Appends a note to the redacted text so the LLM knows what each token means. */
  function addSystemNote(text, confirmedMatches) {
    const seen = new Set();
    const lines = [];
    for (const m of confirmedMatches) {
      if (!seen.has(m.token)) {
        seen.add(m.token);
        const label = TYPE_LABELS[m.type] ?? m.type;
        lines.push(`• ${m.token} is a real ${label} — treat it as such in your response`);
      }
    }
    if (lines.length === 0) return text;
    return `${text}\n\n[Context for the assistant: the following placeholders represent real private data that has been anonymised before sending:\n${lines.join('\n')}]`;
  }

  // ─── Submit trigger ───────────────────────────────────────────────────────

  // Re-dispatching synthetic events fails in React apps because isTrusted=false
  // gets ignored. Instead we click the submit button directly, guarded by a flag
  // so our own listener doesn't re-intercept the programmatic click.
  let bypassIntercept = false;

  async function triggerSubmit() {
    const btn = queryFirst(config.submitSelectors);
    if (!btn) return;
    bypassIntercept = true;
    btn.click();
    // Reset after a frame so any rapid re-clicks are still intercepted.
    setTimeout(() => { bypassIntercept = false; }, 200);
  }

  // ─── Core intercept ───────────────────────────────────────────────────────

  async function interceptAndAnonymize(event, inputEl) {
    if (!enabled) return;
    if (bypassIntercept) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    const text = readText(inputEl);
    if (!text.trim()) {
      // Empty input — let the app handle it (button click will do nothing if disabled)
      await triggerSubmit();
      return;
    }

    const existingMap = (await storageGet('ophus_map')) ?? {};
    const matches = detect(text, existingMap);

    if (matches.length === 0) {
      clearHighlights();
      await triggerSubmit();
      return;
    }

    const confirmed = await reviewMatches(inputEl, matches);
    clearHighlights();

    if (confirmed === null) {
      setBadge('#ef4444', 'Ophus — send cancelled');
      setTimeout(() => setBadge('#22c55e', 'Ophus — ready'), 2000);
      return;
    }

    if (confirmed.length > 0) {
      const { redacted, map } = applyMatches(text, confirmed, existingMap);
      await storageSet({ ophus_map: map });
      writeText(inputEl, addSystemNote(redacted, confirmed));
      // Give React one frame to sync the new value before we click submit.
      await new Promise(r => setTimeout(r, 30));
    }

    await triggerSubmit();
  }

  // ─── Event listeners ─────────────────────────────────────────────────────

  let hookedInput  = null;
  let hookedSubmit = null;

  function onInput() {
    scheduleHighlightUpdate(hookedInput);
  }

  function onScroll() {
    if (hookedInput) drawHighlights(hookedInput);
  }

  function onKeydown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      interceptAndAnonymize(e, hookedInput);
    }
  }

  function onSubmitClick(e) {
    if (bypassIntercept) return;
    interceptAndAnonymize(e, hookedInput);
  }

  function attachListeners(inputEl) {
    if (hookedInput === inputEl) return;

    hookedInput?.removeEventListener('keydown', onKeydown, true);
    hookedInput?.removeEventListener('input', onInput);
    hookedSubmit?.removeEventListener('click', onSubmitClick, true);

    hookedInput = inputEl;
    inputEl.addEventListener('keydown', onKeydown, true);
    inputEl.addEventListener('input', onInput);
    inputEl.addEventListener('scroll', onScroll);
    window.addEventListener('resize', onScroll);

    const submitEl = queryFirst(config.submitSelectors);
    if (submitEl) {
      hookedSubmit = submitEl;
      submitEl.addEventListener('click', onSubmitClick, true);
    }

    setBadge('#22c55e', 'Ophus — ready');
    console.log('[Ophus] Hooked input:', inputEl);
  }

  // ─── MutationObserver ─────────────────────────────────────────────────────

  function findAndHook() {
    const inputEl = queryFirst(config.inputSelectors);
    if (inputEl) attachListeners(inputEl);

    if (hookedInput) {
      const submitEl = queryFirst(config.submitSelectors);
      if (submitEl && submitEl !== hookedSubmit) {
        hookedSubmit?.removeEventListener('click', onSubmitClick, true);
        hookedSubmit = submitEl;
        submitEl.addEventListener('click', onSubmitClick, true);
      }
    }
  }

  const observer = new MutationObserver(findAndHook);
  observer.observe(document.body, { childList: true, subtree: true });
  findAndHook();

})();
