/* ai-ask.js — Optional AI ask widget for Quarto book template
 *
 * Reads the backend endpoint and optional knobs from <meta> tags.
 * If endpoint is empty/missing, the widget aborts silently — preserving
 * the template's "zero-config invisible" rule.
 *
 * Round 3 additions (on top of R2 multi-turn baseline):
 *   - Frozen CONFIG read once at boot (6 meta knobs)
 *   - Citation chips for inline `[源:…]` markers
 *   - Sparkle SVG above welcome
 *   - Top slide-down banner toast (replaces center pill nudge)
 *   - Restore-banner when sessionStorage thread reloaded
 *   - First-visit discoverability popover near trigger
 *   - ↑ on empty textarea recalls last user question
 *   - Updated long-wait nudge copy ("可点击右下角 ■ 停止")
 *   - Optional window.__aiAsk debug API (gated by ai-ask-debug=1)
 *
 * Backend contract (POST JSON, SSE response):
 *   Request:  { question, page_url, page_title, history: [{role, content}, ...] }
 *   Response: text/event-stream with three event types:
 *     event: source   data: {"source": "path or marker"}
 *     event: delta    data: {"text": "incremental token chunk"}
 *     event: done     data: {}
 *   Optional fatal frame:
 *     event: error    data: {"message": "..."}
 */
(function () {
  "use strict";

  // ==== 1. Config (frozen, read once at boot) =============================
  function metaContent(name) {
    var m = document.querySelector('meta[name="' + name + '"]');
    if (!m) return "";
    return (m.getAttribute("content") || "").trim();
  }

  function cleanTitle(raw) {
    if (!raw) return "";
    var t = raw.split(/\s[–—|]\s/)[0];
    t = t.replace(/^第\s*\d+\s*[章节部篇]\s*/, "")
         .replace(/^\d+(\.\d+)*\s+/, "");
    return t.trim();
  }

  function deriveBookFromTitle() {
    var raw = document.title || "";
    var parts = raw.split(/\s[–—|]\s/);
    return parts.length > 1
      ? cleanTitle(parts[parts.length - 1])
      : cleanTitle(raw);
  }

  function readConfig() {
    var endpoint = metaContent("ai-ask-endpoint");

    var label = metaContent("ai-ask-trigger-label") || "问问 AI";

    var shortcutRaw = (metaContent("ai-ask-shortcut") || "j").toLowerCase();
    var shortcut = /^[a-z]$/.test(shortcutRaw) ? shortcutRaw : "j";

    var book = metaContent("ai-ask-book") || deriveBookFromTitle() || "default";

    var debug = metaContent("ai-ask-debug") !== "" &&
                metaContent("ai-ask-debug") !== "0" &&
                metaContent("ai-ask-debug") !== "false";

    var capRaw = parseInt(metaContent("ai-ask-history-cap") || "20", 10);
    if (!isFinite(capRaw)) capRaw = 20;
    var historyCap = Math.max(1, Math.min(100, capRaw));

    return Object.freeze({
      endpoint:    endpoint,
      triggerLabel:label,
      shortcut:    shortcut,
      book:        book,
      debug:       debug,
      historyCap:  historyCap,
    });
  }

  var CONFIG = readConfig();
  if (!CONFIG.endpoint) return; // No endpoint → no DOM, no listeners. Hard exit.

  var SOURCE_MISSING_MARKER = "（无法定位源文档）";
  var STORAGE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
  var SHORTCUT_LABEL = "⌘" + CONFIG.shortcut.toUpperCase();
  var TIP_STORAGE_KEY = "aia-tip-seen";

  // ==== 2. State ==========================================================
  var state = {
    dlg: null,           // <dialog> element (lazy)
    body: null,          // .aia-body (lazy)
    input: null,         // textarea (lazy)
    sendBtn: null,       // submit button (lazy)
    chipText: null,      // header chip text node (lazy)
    trigger: null,       // .aia-trigger element
    thread: [],          // [{role, text, ts, pending?, error?, cancelled?, source?, sourceMissing?}]
    abortCtl: null,      // current AbortController
    inflight: false,
    cancelled: false,
    prevBodyOverflow: "",
    waitT1: 0,
    waitT2: 0,
    nudgeEl: null,
    saveTimer: 0,
    bookKey: "",
    restoreShown: false, // banner injected this open?
    everOpened: false,   // for discoverability tip suppression
  };

  // ==== 3. Tiny DOM helpers ===============================================
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === "class") node.className = attrs[k];
        else if (k === "html") node.innerHTML = attrs[k];
        else if (k.indexOf("on") === 0 && typeof attrs[k] === "function") {
          node.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
        } else {
          node.setAttribute(k, attrs[k]);
        }
      });
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return node;
  }

  function escHTML(s) {
    return String(s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // ==== 4. Markdown renderer ==============================================
  // Uses `marked` (vendored at assets/js/vendor/marked.min.js) for full
  // CommonMark + GFM support: tables, lists, headings, blockquotes, fenced
  // code with language hints, etc. Falls back to a tiny renderer if marked
  // failed to load (offline / blocked).
  //
  // Citation marker matching: [源:xxx], [源：xxx], (参见 ...) — wrapped in
  // accent chip AFTER markdown render, with a placeholder pass so we don't
  // touch markers inside <code> / <pre>.
  var CITE_RE = /(\[源[:：][^\]]+\]|\(参见[^\)]+\))/g;

  function configureMarkedOnce() {
    if (!window.marked || configureMarkedOnce._done) return;
    configureMarkedOnce._done = true;
    try {
      window.marked.setOptions({
        gfm: true,
        breaks: true,
        headerIds: false,
        mangle: false,
      });
    } catch (e) { /* old marked versions take options differently — fine */ }
  }

  function fallbackRender(src) {
    var s = escHTML(src);
    s = s.replace(/```([\s\S]*?)```/g, function (_, code) {
      return "<pre><code>" + code.replace(/^\n+|\n+$/g, "") + "</code></pre>";
    });
    s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.split(/\n{2,}/).map(function (p) {
      if (/^<pre>/.test(p)) return p;
      return "<p>" + p.replace(/\n/g, "<br>") + "</p>";
    }).join("");
    return s;
  }

  // Round 2: pre-pass for Quarto-style fenced-div callouts.
  // marked.js does not understand `::: {.callout-note} … :::`, so we convert
  // them to a `<div class="aia-callout aia-callout--note">…</div>` block.
  // Blank lines around the body let marked still parse markdown inside.
  function preprocessCallouts(src) {
    if (!src || src.indexOf(':::') === -1) return src;
    return src.replace(
      /^:::\s*\{[^}]*\.callout-([A-Za-z0-9_-]+)[^}]*\}\s*\r?\n([\s\S]*?)\r?\n:::\s*$/gm,
      function (_m, kind, body) {
        var safe = kind.toLowerCase().replace(/[^a-z0-9-]/g, '');
        return '<div class="aia-callout aia-callout--' + safe + '">\n\n' + body + '\n\n</div>';
      }
    );
  }

  // Round 2: non-space sentinel survives whitespace collapse around code blocks.
  // The previous " PR<n> " sentinel broke when a code block sat at the buffer
  // edge (no surrounding spaces) — the restore regex would miss and leak
  // literal "PR0" into the output. AIACODE<n>AIAEND has no spaces and no
  // characters that markdown / HTML will mangle.
  function applyCitationChips(html) {
    if (!html) return html;
    var spans = [];
    var stripped = html.replace(/<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi, function (m) {
      spans.push(m);
      return 'AIACODE' + (spans.length - 1) + 'AIAEND';
    });
    stripped = stripped.replace(CITE_RE, function (marker) {
      return '<span class="aia-cite-chip">' + marker + '</span>';
    });
    return stripped.replace(/AIACODE(\d+)AIAEND/g, function (_m, i) {
      return spans[parseInt(i, 10)] || '';
    });
  }

  function renderMarkdown(src) {
    configureMarkedOnce();
    src = preprocessCallouts(String(src || ''));
    var html;
    if (window.marked && typeof window.marked.parse === "function") {
      try { html = window.marked.parse(src); }
      catch (e) { html = fallbackRender(src); }
    } else {
      html = fallbackRender(src);
    }
    return applyCitationChips(html);
  }

  // Round 2: during streaming, a partial buffer may end inside an open ``` fence.
  // marked then renders the rest of the answer as a single code block, which
  // looks broken until the closing fence arrives. Synthesize a temporary
  // closer for render only — never mutate the real accumulator.
  function safeRenderForStream(buf) {
    var lines = String(buf || '').split('\n');
    var fenceCount = 0;
    for (var i = 0; i < lines.length; i++) {
      if (/^```/.test(lines[i])) fenceCount++;
    }
    var src = (fenceCount % 2 === 1) ? (buf + '\n```') : buf;
    return renderMarkdown(src);
  }

  // ==== 5. Storage (sessionStorage thread persistence) ====================
  function computeBookKey() {
    return "aia-history:" + window.location.host + ":" + CONFIG.book;
  }

  function scheduleSave() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveThread, 300);
  }

  function saveThread() {
    if (typeof window === "undefined" || !state.bookKey) return;
    try {
      var clean = [];
      for (var i = 0; i < state.thread.length; i++) {
        var m = state.thread[i];
        if (m.pending || m.streaming || m.error || m.cancelled) continue;
        if (m.role !== "user" && m.role !== "assistant") continue;
        clean.push({
          role: m.role,
          text: m.text,
          ts: m.ts || Date.now(),
          source: m.source || null,
          sourceMissing: !!m.sourceMissing,
        });
      }
      if (clean.length > CONFIG.historyCap) {
        clean = clean.slice(-CONFIG.historyCap);
      }
      var payload = { ts: Date.now(), thread: clean };
      window.sessionStorage.setItem(state.bookKey, JSON.stringify(payload));
    } catch (e) { /* privacy mode etc. — ignore */ }
  }

  // returns true if a thread was actually loaded
  function loadThread() {
    if (typeof window === "undefined" || !state.bookKey) return false;
    try {
      var raw = window.sessionStorage.getItem(state.bookKey);
      if (!raw) return false;
      var data = JSON.parse(raw);
      if (!data || !data.ts || !Array.isArray(data.thread)) return false;
      if (Date.now() - data.ts > STORAGE_TTL_MS) {
        window.sessionStorage.removeItem(state.bookKey);
        return false;
      }
      state.thread = data.thread.filter(function (m) {
        return m && (m.role === "user" || m.role === "assistant") &&
               typeof m.text === "string";
      });
      return state.thread.length > 0;
    } catch (e) { return false; }
  }

  function clearStoredThread() {
    try {
      if (state.bookKey) window.sessionStorage.removeItem(state.bookKey);
    } catch (e) {}
  }

  // ==== 6. Trigger button =================================================
  function buildTrigger() {
    var btn = el("button", {
      type: "button",
      id: "ai-ask-trigger",
      class: "aia-trigger",
      "data-testid": "ai-ask-trigger",
      "aria-haspopup": "dialog",
      "aria-controls": "ai-ask-dialog",
      "aria-expanded": "false",
      "aria-label": CONFIG.triggerLabel,
      title: CONFIG.triggerLabel + " (Cmd/Ctrl+" + CONFIG.shortcut.toUpperCase() + ")",
    });
    btn.innerHTML =
      '<svg class="aia-trigger__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M21 12a8.5 8.5 0 0 1-12.4 7.6L4 21l1.4-4.6A8.5 8.5 0 1 1 21 12Z"/>' +
        '<path d="M12 8.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1Z" fill="currentColor" stroke="none"/>' +
      '</svg>' +
      '<span class="aia-trigger__label">' + escHTML(CONFIG.triggerLabel) + '</span>' +
      '<kbd class="aia-trigger__kbd">' + SHORTCUT_LABEL + '</kbd>';
    btn.addEventListener("click", openDialog);
    return btn;
  }

  function isVisible(el) {
    // Robust check: element AND every ancestor must not be display:none / hidden
    if (!el) return false;
    if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") {
      return false;
    }
    var node = el;
    while (node && node !== document.body) {
      var cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      node = node.parentElement;
    }
    return true;
  }

  function mountTrigger() {
    if (document.getElementById("ai-ask-trigger")) return; // idempotent

    var trigger = buildTrigger();
    state.trigger = trigger;

    // Always use the floating top-right placement.
    // Rationale: Quarto book templates do NOT ship a desktop navbar, and the
    // secondary-nav is hidden at desktop widths. A fixed top-right pill is the
    // only placement that's reliably visible on every page, every viewport.
    trigger.classList.add("aia-trigger--floating");
    document.body.appendChild(trigger);
  }

  // ==== 7. Dialog (lazy build) ============================================
  function ensureDialog() {
    if (state.dlg) return state.dlg;

    var dlg = el("dialog", {
      id: "ai-ask-dialog",
      class: "aia-modal",
      "data-testid": "ai-ask-dialog",
      "aria-labelledby": "aia-title",
    });

    dlg.innerHTML =
      '<div class="aia-modal__inner">' +
        '<header class="aia-header">' +
          '<h2 id="aia-title" class="aia-header__title">' + escHTML(CONFIG.triggerLabel) + '</h2>' +
          '<button type="button" class="aia-header__chip" data-testid="ai-ask-source" tabindex="-1" aria-label="在新标签打开来源页">' +
            '<span class="aia-header__chip-text"></span>' +
          '</button>' +
          '<div class="aia-header__actions">' +
            '<button type="button" class="aia-newchat" data-testid="ai-ask-newchat" aria-label="新对话" title="新对话">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<path d="M12 5v14M5 12h14"/>' +
              '</svg>' +
            '</button>' +
            '<button type="button" class="aia-close" data-testid="ai-ask-close" aria-label="关闭" title="关闭 (Esc)">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<path d="M18 6 6 18M6 6l12 12"/>' +
              '</svg>' +
            '</button>' +
          '</div>' +
        '</header>' +
        '<div class="aia-body" data-testid="ai-ask-messages" role="log" aria-live="polite" aria-relevant="additions" aria-atomic="false"></div>' +
        '<form class="aia-composer" data-testid="ai-ask-form">' +
          '<textarea class="aia-input" data-testid="ai-ask-input" rows="1" autofocus placeholder="输入问题，Enter 发送 / Shift+Enter 换行" aria-label="问题输入" maxlength="4000"></textarea>' +
          '<button type="submit" class="aia-send" data-testid="ai-ask-send" aria-label="发送" disabled>' +
            '<svg class="aia-send__icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
              '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7Z"/>' +
            '</svg>' +
            '<svg class="aia-send__stop" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">' +
              '<rect x="4" y="4" width="10" height="10" rx="2" fill="currentColor"/>' +
            '</svg>' +
          '</button>' +
        '</form>' +
      '</div>';

    document.body.appendChild(dlg);
    state.dlg = dlg;
    state.body = dlg.querySelector(".aia-body");
    state.input = dlg.querySelector(".aia-input");
    state.sendBtn = dlg.querySelector(".aia-send");
    state.chipText = dlg.querySelector(".aia-header__chip-text");

    bindDialogEvents(dlg);
    return dlg;
  }

  function bindDialogEvents(dlg) {
    var form = dlg.querySelector(".aia-composer");
    var closeBtn = dlg.querySelector(".aia-close");
    var newchatBtn = dlg.querySelector(".aia-newchat");
    var chip = dlg.querySelector(".aia-header__chip");

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (state.inflight) { abortCurrent(); return; }
      submit();
    });

    state.sendBtn.addEventListener("click", function (e) {
      if (state.inflight) {
        e.preventDefault();
        abortCurrent();
      }
    });

    state.input.addEventListener("input", function () {
      if (!state.inflight) {
        state.sendBtn.disabled = state.input.value.trim().length === 0;
      }
      state.input.style.height = "auto";
      state.input.style.height = Math.min(state.input.scrollHeight, 160) + "px";
    });

    state.input.addEventListener("keydown", function (e) {
      // ↑ recall: empty textarea, no modifiers, recall last user question
      if (e.key === "ArrowUp" &&
          state.input.value === "" &&
          !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        var last = findLastUserText();
        if (last) {
          e.preventDefault();
          state.input.value = last;
          state.input.dispatchEvent(new Event("input"));
          // caret to end
          try {
            state.input.setSelectionRange(last.length, last.length);
          } catch (err) {}
          return;
        }
      }
      if (e.key === "Enter" && !e.shiftKey) {
        // IME safety — critical for Chinese
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (state.inflight) { abortCurrent(); return; }
        submit();
      }
    });

    closeBtn.addEventListener("click", function () { closeDialog(); });

    newchatBtn.addEventListener("click", function () {
      if (state.thread.length >= 4) {
        showInlineConfirm();
      } else {
        resetThread();
      }
    });

    chip.addEventListener("click", function () {
      window.open(window.location.href, "_blank", "noopener");
    });

    // Click on backdrop = click directly on <dialog>, not inner content
    dlg.addEventListener("click", function (e) {
      if (e.target !== dlg) return;
      if (state.inflight) {
        abortCurrent();
        return;
      }
      closeDialog();
    });

    // Native <dialog> close (Esc / form-method=dialog)
    dlg.addEventListener("close", function () {
      if (state.trigger) state.trigger.setAttribute("aria-expanded", "false");
      document.body.style.overflow = state.prevBodyOverflow;
      clearWaitTimers();
      removeNudge();
    });
  }

  // ==== 8. Open / close / abort ===========================================
  function openDialog() {
    var dlg = ensureDialog();
    if (dlg.open) return;

    state.everOpened = true;
    dismissDiscoveryTip();

    state.chipText.textContent = cleanTitle(document.title) || "本页";

    try {
      dlg.showModal();
    } catch (err) {
      dlg.setAttribute("open", "");
    }

    if (state.trigger) state.trigger.setAttribute("aria-expanded", "true");
    state.prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    renderMessages();
    requestAnimationFrame(function () {
      if (state.input) {
        try { state.input.focus({ preventScroll: true }); }
        catch (e) { state.input.focus(); }
      }
    });
  }

  function closeDialog() {
    if (!state.dlg || !state.dlg.open) return;
    if (state.inflight) {
      abortCurrent();
    }
    clearWaitTimers();
    removeNudge();
    try { state.dlg.close(); }
    catch (e) { state.dlg.removeAttribute("open"); }
  }

  function toggleDialog() {
    if (state.dlg && state.dlg.open) closeDialog();
    else openDialog();
  }

  function abortCurrent() {
    if (!state.inflight) return;
    state.cancelled = true;
    if (state.abortCtl) {
      try { state.abortCtl.abort(); } catch (e) {}
    }
    // Streaming finalize is handled inside streamAnswer's catch (AbortError);
    // here we only handle the legacy/pending-bubble case so the UI doesn't
    // get stuck on the 3-dot loader if abort fires before any bytes arrive.
    for (var i = state.thread.length - 1; i >= 0; i--) {
      if (state.thread[i].pending) {
        state.thread[i] = {
          role: "assistant",
          text: "已取消",
          cancelled: true,
          ts: Date.now(),
        };
        renderMessages();
        break;
      }
    }
    // streamAnswer's .finally() will also flip these, but we do it eagerly
    // for snappy UI feedback.
    state.inflight = false;
    state.abortCtl = null;
    setSendMode("idle");
    clearWaitTimers();
    removeNudge();
  }

  // ==== 9. Send button mode ===============================================
  function setSendMode(mode) {
    if (!state.sendBtn) return;
    if (mode === "inflight") {
      state.sendBtn.classList.add("aia-send--inflight");
      state.sendBtn.classList.remove("aia-send--loading");
      state.sendBtn.setAttribute("type", "button");
      state.sendBtn.setAttribute("aria-label", "停止生成");
      state.sendBtn.disabled = false;
    } else {
      state.sendBtn.classList.remove("aia-send--inflight");
      state.sendBtn.classList.remove("aia-send--loading");
      state.sendBtn.setAttribute("type", "submit");
      state.sendBtn.setAttribute("aria-label", "发送");
      state.sendBtn.disabled = !state.input || state.input.value.trim().length === 0;
    }
  }

  // ==== 10. Rendering (messages, welcome, bubbles) ========================
  function renderMessages() {
    if (!state.body) return;
    state.body.innerHTML = "";

    // Restore-banner injection (only if thread was reloaded from storage)
    if (state.restoreShown && state.thread.length > 0) {
      state.body.appendChild(buildRestoreBanner());
    }

    if (state.thread.length === 0) {
      state.body.appendChild(renderWelcome());
      scheduleSave();
      return;
    }

    var lastAssistantIdx = -1;
    for (var i = state.thread.length - 1; i >= 0; i--) {
      var m = state.thread[i];
      if (m.role === "assistant" && !m.pending && !m.error && !m.cancelled) {
        lastAssistantIdx = i; break;
      }
    }

    state.thread.forEach(function (m, idx) {
      state.body.appendChild(renderBubble(m, idx === lastAssistantIdx));
    });
    scrollToBottom();
    scheduleSave();
  }

  function buildRestoreBanner() {
    var userTurns = 0;
    for (var i = 0; i < state.thread.length; i++) {
      if (state.thread[i].role === "user") userTurns++;
    }
    var banner = el("div", {
      class: "aia-restore-banner",
      role: "status",
      "data-testid": "ai-ask-restore",
    });
    banner.innerHTML =
      '<span class="aia-restore-banner__dot" aria-hidden="true"></span>' +
      '<span class="aia-restore-banner__text">已恢复上次对话（' + userTurns + ' 个问题）</span>';
    var clearBtn = el("button", {
      type: "button",
      class: "aia-restore-banner__clear",
      "aria-label": "清空已恢复的对话",
    }, ["清空"]);
    clearBtn.addEventListener("click", function () {
      state.restoreShown = false;
      resetThread();
    });
    var dismissBtn = el("button", {
      type: "button",
      class: "aia-restore-banner__dismiss",
      "aria-label": "关闭提示",
      title: "关闭提示",
    }, ["×"]);
    dismissBtn.addEventListener("click", function () {
      state.restoreShown = false;
      banner.remove();
    });
    banner.appendChild(clearBtn);
    banner.appendChild(dismissBtn);
    return banner;
  }

  function renderWelcome() {
    var wrap = el("div", { class: "aia-welcome" });

    // Sparkle SVG (4-point sparkle + offset dot, currentColor, ~stroke 1.5)
    var spark = document.createElement("div");
    spark.className = "aia-welcome__sparkle";
    spark.setAttribute("aria-hidden", "true");
    spark.innerHTML =
      '<svg viewBox="0 0 32 32" width="32" height="32" fill="none" ' +
        'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M16 4 L17.6 13 L26 14.5 L17.6 16 L16 25 L14.4 16 L6 14.5 L14.4 13 Z" ' +
          'fill="currentColor" fill-opacity="0.18"/>' +
        '<path d="M24 5 L24.7 7.3 L27 8 L24.7 8.7 L24 11 L23.3 8.7 L21 8 L23.3 7.3 Z" ' +
          'fill="currentColor" fill-opacity="0.35"/>' +
      '</svg>';
    wrap.appendChild(spark);

    wrap.appendChild(el("h3", { class: "aia-welcome__title" },
      ["有什么想问这本书的？"]));
    wrap.appendChild(el("p", { class: "aia-welcome__sub" },
      ["AI 会基于本页内容回答；按 Esc 关闭。"]));

    var chips = [
      "总结这一页的要点",
      "这一页里我应该重点掌握什么？",
      "帮我用一个例子解释这一页的关键概念",
    ];
    var row = el("div", { class: "aia-suggestions" });
    chips.forEach(function (text) {
      var c = el("button", {
        type: "button",
        class: "aia-suggest",
        "data-testid": "ai-ask-suggest",
      }, [text]);
      c.addEventListener("click", function () {
        state.input.value = text;
        state.input.dispatchEvent(new Event("input"));
        state.input.focus();
      });
      row.appendChild(c);
    });
    wrap.appendChild(row);
    return wrap;
  }

  function renderBubble(m, isLastAssistant) {
    if (m.streaming) {
      // Streaming bubble: rendered Markdown + blinking caret. No actions yet.
      var sNode = el("div", {
        class: "aia-msg aia-msg--assistant aia-msg--streaming",
        "aria-busy": "true",
      });
      var sBody = document.createElement("div");
      sBody.className = "aia-msg__body";
      var bodyHtml = "";
      if (m.sourceMissing) {
        bodyHtml += '<div class="aia-warn" role="note">' +
                    '未找到本页源文档，回答可能不基于本书内容。' +
                    '</div>';
      }
      // Round 2: stream-safe render (close orphan ``` for render only)
      bodyHtml += safeRenderForStream(m.text || "");
      bodyHtml += '<span class="aia-cursor" aria-hidden="true">▍</span>';
      sBody.innerHTML = bodyHtml;
      sNode.appendChild(sBody);
      decorateCodeBlocks(sBody);
      return sNode;
    }
    if (m.pending) {
      return el("div", {
        class: "aia-msg aia-msg--assistant aia-msg--pending",
        "aria-busy": "true",
      }, [
        el("span", { class: "aia-sr-only" }, ["正在生成回答"]),
        el("span", { class: "aia-dot" }),
        el("span", { class: "aia-dot" }),
        el("span", { class: "aia-dot" }),
      ]);
    }
    if (m.error) {
      var box = el("div", { class: "aia-msg aia-msg--system aia-msg--error" });
      box.innerHTML = "<strong>出错：</strong>" + escHTML(m.text);
      var retry = el("button", {
        type: "button",
        class: "aia-retry",
        "data-testid": "ai-ask-retry",
      }, ["重试"]);
      retry.addEventListener("click", function () {
        var lastUser = findLastUserText();
        if (!lastUser) return;
        while (state.thread.length) {
          var top = state.thread[state.thread.length - 1];
          if (top.role === "user") { state.thread.pop(); break; }
          state.thread.pop();
        }
        renderMessages();
        submitQuestion(lastUser, false);
      });
      box.appendChild(retry);
      return box;
    }

    var cls = "aia-msg aia-msg--" + (m.role === "user" ? "user" : "assistant");
    if (m.cancelled) cls += " aia-msg--cancelled";
    var node = el("div", { class: cls });
    if (m.role === "user") {
      node.innerHTML = "<p>" + escHTML(m.text).replace(/\n/g, "<br>") + "</p>";
    } else {
      var html = "";
      if (m.sourceMissing) {
        html += '<div class="aia-warn" role="note">' +
                '未找到本页源文档，回答可能不基于本书内容。' +
                '</div>';
      }
      html += renderMarkdown(m.text);
      node.innerHTML = html;
      decorateCodeBlocks(node);
      if (!m.cancelled) {
        node.appendChild(buildBubbleActions(m, isLastAssistant));
      }
    }
    return node;
  }

  // ==== 11. Bubble actions (copy / regen / cite) ==========================
  function buildBubbleActions(m, isLastAssistant) {
    var row = el("div", { class: "aia-bubble__actions" });

    // Copy button
    var copyBtn = el("button", {
      type: "button",
      class: "aia-bubble__act aia-bubble__act--copy",
      "aria-label": "复制回答",
      title: "复制回答",
      "data-testid": "ai-ask-copy",
    });
    copyBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<rect x="9" y="9" width="11" height="11" rx="2"/>' +
        '<path d="M5 15V5a2 2 0 0 1 2-2h10"/>' +
      '</svg>' +
      '<span class="aia-bubble__tip" aria-hidden="true">复制</span>';
    copyBtn.addEventListener("click", function () {
      var tip = copyBtn.querySelector(".aia-bubble__tip");
      var done = function (ok) {
        if (tip) tip.textContent = ok ? "已复制" : "复制失败";
        copyBtn.classList.add("is-flash");
        setTimeout(function () {
          copyBtn.classList.remove("is-flash");
          if (tip) tip.textContent = "复制";
        }, 1400);
      };
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) {
          done(false);
          return;
        }
        navigator.clipboard.writeText(m.text).then(
          function () { done(true); },
          function () { done(false); }
        );
      } catch (e) { done(false); }
    });
    row.appendChild(copyBtn);

    // Regenerate button (last assistant only)
    if (isLastAssistant) {
      var regenBtn = el("button", {
        type: "button",
        class: "aia-bubble__act aia-bubble__act--regen",
        "aria-label": "重新生成",
        title: "重新生成",
        "data-testid": "ai-ask-regen",
      });
      if (state.inflight) regenBtn.disabled = true;
      regenBtn.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>' +
        '</svg>' +
        '<span class="aia-bubble__tip" aria-hidden="true">重新生成</span>';
      regenBtn.addEventListener("click", function () {
        if (state.inflight) return;
        var lastUser = findLastUserText();
        if (!lastUser) return;
        while (state.thread.length &&
               state.thread[state.thread.length - 1].role === "assistant") {
          state.thread.pop();
        }
        submitQuestion(lastUser, true);
      });
      row.appendChild(regenBtn);
    }

    // 查看原文 link (when source is a real path)
    if (m.source && m.source !== SOURCE_MISSING_MARKER) {
      var url = resolveSourceUrl(m.source);
      if (url) {
        var basename = m.source.split("/").pop().replace(/\.(md|qmd)$/i, "");
        var link = el("a", {
          class: "aia-cite",
          href: url,
          target: "_blank",
          rel: "noopener",
          "data-testid": "ai-ask-cite",
          title: "在新标签打开：" + m.source,
        });
        link.innerHTML =
          '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v7H3V3h7"/>' +
          '</svg>' +
          '<span>查看原文 · ' + escHTML(basename) + '</span>';
        row.appendChild(link);
      }
    }

    return row;
  }

  function resolveSourceUrl(source) {
    try {
      var rel = source.replace(/\.(md|qmd)$/i, ".html");
      var u = new URL(rel, window.location.origin + "/");
      if (u.origin !== window.location.origin) return null;
      return u.href;
    } catch (e) { return null; }
  }

  function findLastUserText() {
    for (var i = state.thread.length - 1; i >= 0; i--) {
      if (state.thread[i].role === "user") return state.thread[i].text;
    }
    return null;
  }

  function decorateCodeBlocks(scope) {
    var pres = scope.querySelectorAll("pre");
    pres.forEach(function (pre) {
      if (pre.querySelector(".aia-copy")) return;
      var btn = el("button", {
        type: "button",
        class: "aia-copy",
        "aria-label": "复制代码",
      }, ["复制"]);
      btn.addEventListener("click", function () {
        var code = pre.querySelector("code");
        var text = code ? code.textContent : pre.textContent;
        var ok = function () {
          btn.textContent = "已复制";
          setTimeout(function () { btn.textContent = "复制"; }, 1400);
        };
        var fail = function () { btn.textContent = "失败"; };
        try {
          if (!navigator.clipboard || !navigator.clipboard.writeText) {
            fail();
            return;
          }
          navigator.clipboard.writeText(text).then(ok, fail);
        } catch (e) { fail(); }
      });
      pre.appendChild(btn);
    });
  }

  function scrollToBottom() {
    if (!state.body) return;
    state.body.scrollTop = state.body.scrollHeight;
  }

  // ==== 12. Submit / fetch (network) ======================================
  function buildHistory() {
    var out = [];
    for (var i = 0; i < state.thread.length; i++) {
      var m = state.thread[i];
      if (m.pending || m.streaming || m.error || m.cancelled) continue;
      if (m.role !== "user" && m.role !== "assistant") continue;
      var content = (m.text || "").toString();
      if (!content.trim()) continue;
      out.push({ role: m.role, content: content });
    }
    if (out.length > CONFIG.historyCap) out = out.slice(-CONFIG.historyCap);
    return out;
  }

  function submit() {
    var text = state.input.value.trim();
    if (!text || state.inflight) return;
    state.input.value = "";
    state.input.style.height = "auto";
    submitQuestion(text, false);
  }

  function submitQuestion(text, alreadyPushed) {
    if (!text || state.inflight) return;

    // First user input dismisses the restore banner
    if (state.restoreShown) {
      state.restoreShown = false;
    }

    if (!alreadyPushed) {
      state.thread.push({ role: "user", text: text, ts: Date.now() });
    }
    var historyPayload = buildHistory();
    if (alreadyPushed && historyPayload.length &&
        historyPayload[historyPayload.length - 1].role === "user" &&
        historyPayload[historyPayload.length - 1].content === text) {
      historyPayload = historyPayload.slice(0, -1);
    }

    state.thread.push({ role: "assistant", text: "", pending: true });
    renderMessages();

    state.cancelled = false;
    state.abortCtl = new AbortController();
    state.inflight = true;
    setSendMode("inflight");
    startWaitTimers();

    return streamAnswer(text, historyPayload);
  }

  // ==== 12b. SSE streaming reader =========================================
  // Patches the streaming assistant bubble's body in place on each `delta`
  // event without rebuilding the whole message list. Falls back gracefully
  // if the response is JSON (legacy backend).
  function findStreamingBubbleBody() {
    if (!state.body) return null;
    var node = state.body.querySelector(".aia-msg--streaming .aia-msg__body");
    return node || null;
  }

  function streamAnswer(text, historyPayload) {
    // Mutable state for this single stream:
    var pendingIdx = -1;
    for (var i = state.thread.length - 1; i >= 0; i--) {
      if (state.thread[i].pending) { pendingIdx = i; break; }
    }
    var assistantMarkdown = "";
    var sourceLabel = null;
    var sourceMissing = false;
    var finishReason = null;
    var streamingStarted = false;
    var receivedAny = false;
    var fatalErr = null;

    function ensureStreamingBubble() {
      if (streamingStarted) return;
      streamingStarted = true;
      if (pendingIdx < 0) return;
      state.thread[pendingIdx] = {
        role: "assistant",
        text: "",
        streaming: true,
        source: sourceLabel,
        sourceMissing: sourceMissing,
        ts: Date.now(),
      };
      renderMessages();
    }

    function patchStreamingBubble() {
      var bodyEl = findStreamingBubbleBody();
      if (!bodyEl) return;
      var html = "";
      if (sourceMissing) {
        html += '<div class="aia-warn" role="note">' +
                '未找到本页源文档，回答可能不基于本书内容。' +
                '</div>';
      }
      // Round 2: safeRenderForStream wraps any unclosed ``` fence so the
      // mid-stream render doesn't briefly turn the whole answer into one
      // giant code block.
      html += safeRenderForStream(assistantMarkdown);
      html += '<span class="aia-cursor" aria-hidden="true">▍</span>';
      bodyEl.innerHTML = html;
      decorateCodeBlocks(bodyEl);
      scrollToBottom();
    }

    function finalize(opts) {
      // opts: { cancelled, errorMsg }
      opts = opts || {};
      if (pendingIdx < 0) return;
      // Find current index of the streaming/pending message (may have shifted? No — push only happens at submit time)
      var idx = pendingIdx;
      if (opts.errorMsg) {
        state.thread[idx] = {
          role: "assistant",
          error: true,
          text: opts.errorMsg,
          ts: Date.now(),
        };
      } else if (opts.cancelled) {
        var partial = (assistantMarkdown || "").trim();
        state.thread[idx] = {
          role: "assistant",
          text: partial ? partial + "\n\n_(已停止)_" : "已取消",
          cancelled: true,
          source: sourceLabel,
          sourceMissing: sourceMissing,
          ts: Date.now(),
        };
      } else {
        var finalText = assistantMarkdown || "（后端没有返回内容）";
        if (finishReason === "length" && assistantMarkdown) {
          finalText += '\n\n<span class="aia-truncated">（回复被长度限制截断；可继续提问让我接着说）</span>';
        }
        state.thread[idx] = {
          role: "assistant",
          text: finalText,
          source: sourceLabel,
          sourceMissing: sourceMissing,
          finishReason: finishReason,
          ts: Date.now(),
        };
      }
      renderMessages();
    }

    function handleEvent(eventName, dataObj) {
      receivedAny = true;
      if (eventName === "source") {
        sourceLabel = (dataObj && dataObj.source) || null;
        sourceMissing = sourceLabel === SOURCE_MISSING_MARKER;
        // Don't render yet — wait for first delta to swap pending → streaming.
      } else if (eventName === "delta") {
        var t = dataObj && typeof dataObj.text === "string" ? dataObj.text : "";
        if (!t) return;
        assistantMarkdown += t;
        ensureStreamingBubble();
        patchStreamingBubble();
      } else if (eventName === "meta") {
        if (dataObj && typeof dataObj.finish_reason === "string") {
          finishReason = dataObj.finish_reason;
        }
      } else if (eventName === "done") {
        // Stream complete — let caller's then() handle finalize.
      } else if (eventName === "error") {
        fatalErr = (dataObj && dataObj.message) || "未知错误";
      }
    }

    function parseSseBuffer(buf) {
      // Splits buffer on blank lines; returns {events: [{name, data}], rest}
      var out = [];
      var idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        var raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        var name = "message";
        var dataLines = [];
        var lines = raw.split("\n");
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i];
          if (!line) continue;
          if (line.charAt(0) === ":") continue; // SSE comment
          var colon = line.indexOf(":");
          var field = colon === -1 ? line : line.slice(0, colon);
          var value = colon === -1 ? "" : line.slice(colon + 1);
          if (value.charAt(0) === " ") value = value.slice(1);
          if (field === "event") name = value;
          else if (field === "data") dataLines.push(value);
        }
        if (dataLines.length === 0) continue;
        var dataStr = dataLines.join("\n");
        var dataObj = null;
        try { dataObj = JSON.parse(dataStr); } catch (e) { dataObj = { raw: dataStr }; }
        out.push({ name: name, data: dataObj });
      }
      return { events: out, rest: buf };
    }

    return fetch(CONFIG.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
      },
      body: JSON.stringify({
        question: text,
        page_url: window.location.href,
        page_title: document.title,
        history: historyPayload,
      }),
      signal: state.abortCtl.signal,
    })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        var ctype = (r.headers.get("Content-Type") || "").toLowerCase();
        // Legacy fallback: backend returned JSON instead of SSE
        if (ctype.indexOf("application/json") !== -1) {
          return r.json().then(function (data) {
            if (state.cancelled) return null;
            assistantMarkdown = String((data && (data.answer || data.error)) || "（后端没有返回内容）");
            sourceLabel = (data && data.source) || null;
            sourceMissing = sourceLabel === SOURCE_MISSING_MARKER;
            finalize({});
            return assistantMarkdown;
          });
        }
        if (!r.body || !r.body.getReader) {
          throw new Error("浏览器不支持流式响应");
        }
        var reader = r.body.getReader();
        var dec = new TextDecoder("utf-8");
        var buffer = "";
        function pump() {
          return reader.read().then(function (res) {
            if (res.done) {
              // Drain any final partial frame
              if (buffer.length) {
                var parsed = parseSseBuffer(buffer + "\n\n");
                parsed.events.forEach(function (ev) { handleEvent(ev.name, ev.data); });
                buffer = parsed.rest;
              }
              if (state.cancelled) return null;
              if (fatalErr) {
                finalize({ errorMsg: fatalErr });
              } else if (!receivedAny) {
                finalize({ errorMsg: "服务端未返回任何数据" });
              } else {
                finalize({});
              }
              return assistantMarkdown;
            }
            buffer += dec.decode(res.value, { stream: true });
            var parsed = parseSseBuffer(buffer);
            buffer = parsed.rest;
            parsed.events.forEach(function (ev) { handleEvent(ev.name, ev.data); });
            if (fatalErr) {
              try { reader.cancel(); } catch (e) {}
              if (!state.cancelled) finalize({ errorMsg: fatalErr });
              return null;
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) {
        if (state.cancelled) {
          // Cancellation path — finalize as cancelled with whatever we have
          finalize({ cancelled: true });
          return null;
        }
        if (err && err.name === "AbortError") {
          finalize({ cancelled: true });
          return null;
        }
        var msg = (err && err.message) || String(err);
        finalize({ errorMsg: msg });
        return null;
      })
      .finally(function () {
        state.inflight = false;
        state.abortCtl = null;
        setSendMode("idle");
        clearWaitTimers();
        removeNudge();
      });
  }

  function replacePending(msg) {
    for (var i = state.thread.length - 1; i >= 0; i--) {
      if (state.thread[i].pending) {
        state.thread[i] = msg;
        break;
      }
    }
    renderMessages();
  }

  // ==== 13. Long-wait nudges (top slide-down banner) ======================
  function startWaitTimers() {
    clearWaitTimers();
    state.waitT1 = setTimeout(function () {
      showNudge("正在思考…可点击右下角 ■ 停止");
    }, 10000);
    state.waitT2 = setTimeout(function () {
      showNudge("仍在思考…可点击右下角 ■ 停止生成");
    }, 25000);
  }

  function clearWaitTimers() {
    if (state.waitT1) { clearTimeout(state.waitT1); state.waitT1 = 0; }
    if (state.waitT2) { clearTimeout(state.waitT2); state.waitT2 = 0; }
  }

  function showNudge(text) {
    if (!state.body) return;
    if (!state.nudgeEl || !state.nudgeEl.isConnected) {
      state.nudgeEl = el("div", {
        class: "aia-toast",
        role: "status",
        "aria-live": "polite",
      });
      state.body.appendChild(state.nudgeEl);
      // trigger entry animation next frame
      requestAnimationFrame(function () {
        if (state.nudgeEl) state.nudgeEl.classList.add("aia-toast--show");
      });
    }
    state.nudgeEl.textContent = text;
  }

  function removeNudge() {
    if (state.nudgeEl && state.nudgeEl.parentNode) {
      state.nudgeEl.parentNode.removeChild(state.nudgeEl);
    }
    state.nudgeEl = null;
  }

  // ==== 14. New chat / inline confirm =====================================
  function resetThread() {
    if (state.abortCtl) {
      try { state.abortCtl.abort(); } catch (e) {}
    }
    state.cancelled = false;
    state.thread = [];
    state.inflight = false;
    state.abortCtl = null;
    state.restoreShown = false;
    setSendMode("idle");
    clearWaitTimers();
    removeNudge();
    clearStoredThread();
    renderMessages();
  }

  function showInlineConfirm() {
    if (!state.body) return;
    if (state.body.querySelector(".aia-confirm")) return;
    var row = el("div", { class: "aia-confirm" }, [
      el("span", null, ["清空当前对话？"]),
      (function () {
        var ok = el("button", {
          type: "button",
          class: "aia-confirm__btn aia-confirm__btn--primary",
        }, ["确认"]);
        ok.addEventListener("click", function () { resetThread(); });
        return ok;
      })(),
      (function () {
        var cancel = el("button", {
          type: "button",
          class: "aia-confirm__btn aia-confirm__btn--ghost",
        }, ["取消"]);
        cancel.addEventListener("click", function () { row.remove(); });
        return cancel;
      })(),
    ]);
    state.body.appendChild(row);
    scrollToBottom();
  }

  // ==== 15. Discoverability tip (5s after boot, once per browser) ========
  var discoveryTipEl = null;
  var discoveryTipTimer = 0;

  function mountDiscoverTip() {
    // Honor reduced-motion preference
    try {
      if (window.matchMedia &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        return;
      }
    } catch (e) {}
    try {
      if (window.localStorage.getItem(TIP_STORAGE_KEY)) return;
    } catch (e) { return; }
    if (state.everOpened) return;
    if (window.innerWidth < 576) return;
    if (!state.trigger || !state.trigger.isConnected) return;

    var cmdLabel = (navigator.platform || "").indexOf("Mac") !== -1
      ? "⌘" : "Ctrl";
    var keyLabel = cmdLabel + "+" + CONFIG.shortcut.toUpperCase();

    var tip = el("div", {
      class: "aia-discover-tip",
      role: "status",
    });
    tip.innerHTML =
      '<span>按 <kbd>' + keyLabel + '</kbd> 唤起 AI</span>' +
      '<button type="button" class="aia-discover-tip__close" aria-label="知道了">×</button>';
    document.body.appendChild(tip);
    discoveryTipEl = tip;

    // anchor near trigger
    positionDiscoveryTip();
    window.addEventListener("resize", positionDiscoveryTip);
    window.addEventListener("scroll", dismissDiscoveryTip, { passive: true });

    var closeBtn = tip.querySelector(".aia-discover-tip__close");
    if (closeBtn) {
      closeBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        dismissDiscoveryTip();
      });
    }

    // Click on trigger also dismisses
    if (state.trigger) {
      state.trigger.addEventListener("click", dismissDiscoveryTip, { once: true });
    }

    document.addEventListener("keydown", dismissDiscoveryTipOnce, true);

    discoveryTipTimer = setTimeout(dismissDiscoveryTip, 12000);

    requestAnimationFrame(function () {
      if (discoveryTipEl) discoveryTipEl.classList.add("aia-discover-tip--show");
    });
  }

  // Backwards-compat alias (older callsites used maybeShowDiscoveryTip)
  var maybeShowDiscoveryTip = mountDiscoverTip;

  function positionDiscoveryTip() {
    if (!discoveryTipEl || !state.trigger) return;
    var r = state.trigger.getBoundingClientRect();
    discoveryTipEl.style.top = (r.bottom + 8) + "px";
    var rightEdge = window.innerWidth - r.right;
    discoveryTipEl.style.right = rightEdge + "px";
  }

  function dismissDiscoveryTipOnce() {
    dismissDiscoveryTip();
  }

  function dismissDiscoveryTip() {
    if (!discoveryTipEl) return;
    try { window.localStorage.setItem(TIP_STORAGE_KEY, "1"); } catch (e) {}
    if (discoveryTipTimer) {
      clearTimeout(discoveryTipTimer);
      discoveryTipTimer = 0;
    }
    var node = discoveryTipEl;
    discoveryTipEl = null;
    node.classList.remove("aia-discover-tip--show");
    setTimeout(function () {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }, 200);
    window.removeEventListener("resize", positionDiscoveryTip);
    window.removeEventListener("scroll", dismissDiscoveryTip);
    document.removeEventListener("keydown", dismissDiscoveryTipOnce, true);
    if (state.trigger) {
      state.trigger.removeEventListener("click", dismissDiscoveryTip);
    }
  }

  // ==== 16. Keyboard shortcuts ===========================================
  function bindShortcuts() {
    document.addEventListener("keydown", function (e) {
      // Cmd/Ctrl + <CONFIG.shortcut> → toggle
      if ((e.metaKey || e.ctrlKey) &&
          e.key && e.key.toLowerCase() === CONFIG.shortcut) {
        e.preventDefault();
        toggleDialog();
        return;
      }
      // "/" opens, only when not typing somewhere and dialog closed
      if (e.key === "/" && !(state.dlg && state.dlg.open)) {
        var t = e.target;
        var tag = t && t.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" ||
            (t && t.isContentEditable)) return;
        e.preventDefault();
        openDialog();
      }
    });
  }

  // ==== 17. Debug API (gated by ai-ask-debug=1) ===========================
  function mountDebugAPI() {
    if (!CONFIG.debug) return;
    try {
      window.__aiAsk = Object.freeze({
        version: "3.0.0",
        config: CONFIG,
        open: openDialog,
        close: closeDialog,
        send: function (q) {
          openDialog();
          return submitQuestion(String(q || ""), false);
        },
        getThread: function () {
          try { return JSON.parse(JSON.stringify(state.thread)); }
          catch (e) { return state.thread.slice(); }
        },
        clearThread: resetThread,
        getEndpoint: function () { return CONFIG.endpoint; },
        getConfig: function () { return CONFIG; },
      });
      console.info("[ai-ask] debug API mounted (window.__aiAsk)");
    } catch (e) {
      console.warn("[ai-ask] debug API mount failed:", e);
    }
  }

  // ==== 18. Boot ==========================================================
  function boot() {
    state.bookKey = computeBookKey();
    var hadThread = loadThread();
    state.restoreShown = hadThread;
    mountTrigger();
    bindShortcuts();
    mountDebugAPI();
    // Discoverability tip: 5s after page load, if endpoint is configured
    // and trigger mounted (CONFIG.endpoint is required for boot to run at all)
    if (state.trigger) {
      setTimeout(mountDiscoverTip, 5000);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // bfcache safety: re-mount trigger if it was lost on back/forward navigation
  window.addEventListener("pageshow", function () {
    if (!document.getElementById("ai-ask-trigger")) mountTrigger();
  });
})();
