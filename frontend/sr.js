// ═══════════════════════════════════════════════
//  sr.js — BugBeat Screen Reader (every page)
//  Reads the page aloud with the browser's own speech (Web Speech API),
//  for users who cannot see the screen well. It needs no account and no
//  server, and it does not replace NVDA, Narrator, VoiceOver or TalkBack:
//  the pages also carry labels and live regions for those readers.
//
//  While it is on, it reads:
//    • the button, link, field or issue that gets the keyboard focus,
//      with its state (on/off, expanded, value…)
//    • the messages BugBeat shows (results, errors, toasts), taken from
//      the page's live regions (role="status" / "alert" / aria-live)
//
//  Turning it on or off (saved in this browser, so it stays on from the
//  landing page through sign-up, login and the app):
//    • any element with [data-sr-toggle] (a button, or a switch in
//      Settings → Preferences); pages without one get a button next to
//      the theme toggle
//    • Alt+Shift+S on any page
//  Speech speed: an <input type="range" data-sr-rate> (Settings).
//
//  Shortcuts (Alt+Shift + a letter; on a Mac, Option+Shift):
//    S on/off   H list of shortcuts   W where am I   Q (or Ctrl) stop
//    In the editor page (window.BBApp from app.js):
//    L read the current line and its issue   N / P next / previous issue
//    R read the results summary              E go to the code editor
// ═══════════════════════════════════════════════
(function () {
  if (window.BBReader) return;
  const KEY = 'cb-sr', RATE_KEY = 'cb-sr-rate';
  const synth = window.speechSynthesis;
  const supported = !!(synth && window.SpeechSynthesisUtterance);

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
  };
  let on = supported && store.get(KEY) === 'on';
  let rate = Math.min(1.8, Math.max(0.6, parseFloat(store.get(RATE_KEY)) || 1));

  // ── Speech ──────────────────────────────────
  let voice = null;
  function pickVoice() {
    if (!supported) return;
    const vs = synth.getVoices();
    voice = vs.find(v => /^en[-_]US/i.test(v.lang) && v.localService) ||
            vs.find(v => /^en[-_]US/i.test(v.lang)) ||
            vs.find(v => /^en/i.test(v.lang)) || null;
  }
  if (supported) {
    pickVoice();
    if (synth.addEventListener) synth.addEventListener('voiceschanged', pickVoice);
  }

  // Browsers only allow speech after the user has pressed a key or
  // clicked on the page, so anything said before that waits.
  let activated = !!(navigator.userActivation && navigator.userActivation.hasBeenActive);
  let pending = [];
  ['keydown', 'pointerdown', 'touchstart'].forEach(t =>
    window.addEventListener(t, () => {
      if (activated) return;
      activated = true;
      const queued = pending; pending = [];
      queued.forEach(p => speak(p.text, p.opts));
    }, { capture: true }));

  // Long text is split into sentences: some browsers stop reading a
  // single utterance after about fifteen seconds.
  function chunks(text) {
    const parts = String(text).replace(/\s+/g, ' ').trim()
      .match(/[^.!?;:]+[.!?;:]*\s*/g) || [];
    const out = [];
    let cur = '';
    for (const p of parts) {
      if ((cur + p).length > 180 && cur) { out.push(cur.trim()); cur = ''; }
      cur += p;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  // Symbols that speech engines skip or misread.
  function speakable(t) {
    return String(t)
      .replace(/‼︎?|‼︎?/g, ' critical ')
      .replace(/✕|✖/g, ' error ')
      .replace(/(^|\s)!(\s|$)/g, '$1 warning $2')
      .replace(/✓|✅/g, ' ')
      .replace(/\s*[→⟶]\s*/g, ', ')
      .replace(/[←]/g, ' ')
      .replace(/[↗↺⤓⎙▶■●🔒🎵🐞🔊🔇💡]/gu, ' ')
      .replace(/\s+/g, ' ').trim();
  }

  let caption = null, captionTimer = null;
  function showCaption(text) {
    if (!caption) {
      caption = document.createElement('div');
      caption.className = 'bb-sr-caption';
      caption.setAttribute('aria-hidden', 'true');
      document.body.appendChild(caption);
    }
    caption.textContent = '🔊 ' + text;
    caption.hidden = false;
    clearTimeout(captionTimer);
    captionTimer = setTimeout(() => { caption.hidden = true; }, Math.max(2500, text.length * 70));
  }

  function speak(text, opts = {}) {
    if (!on || !supported || !text) return;
    const clean = speakable(text);
    if (!clean) return;
    if (!activated) {
      if (opts.interrupt) pending = [];
      pending.push({ text, opts });
      pending = pending.slice(-3);
      return;
    }
    if (opts.interrupt) synth.cancel();
    showCaption(clean);
    for (const c of chunks(clean)) {
      const u = new SpeechSynthesisUtterance(c);
      u.rate = rate;
      u.lang = (voice && voice.lang) || 'en-US';
      if (voice) u.voice = voice;
      synth.speak(u);
    }
  }
  function stop() {
    if (supported) synth.cancel();
    if (caption) caption.hidden = true;
  }

  // ── What an element is called, and what it is ─
  const visible = (el) => !!el && !el.closest('[hidden],[aria-hidden="true"]') && el.getClientRects().length > 0;

  function textOf(el) {
    if (!el) return '';
    if (el.nodeType === 3) return el.textContent;
    if (el.nodeType !== 1) return '';
    if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return '';
    if (/^(SCRIPT|STYLE|SVG|svg|TEMPLATE)$/.test(el.tagName)) return '';
    if (el.tagName === 'IMG') return el.getAttribute('alt') || '';
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
    let s = '';
    el.childNodes.forEach(n => { s += ' ' + textOf(n); });
    return s;
  }
  const squash = (s, max = 400) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  };

  function nameOf(el) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map(id => textOf(document.getElementById(id))).join(' ');
      if (squash(t)) return squash(t);
    }
    if (el.getAttribute('aria-label')) return squash(el.getAttribute('aria-label'));
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
      let lab = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
      if (!lab) lab = el.closest('label');
      if (lab) {
        const copy = lab.cloneNode(true);
        copy.querySelectorAll('input,select,textarea,.cb-set__hint').forEach(n => n.remove());
        const t = squash(textOf(copy));
        if (t) return t;
      }
      return squash(el.getAttribute('placeholder') || el.getAttribute('title') || '');
    }
    const t = squash(textOf(el));
    return t || squash(el.getAttribute('title') || '');
  }

  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r) return { switch: 'switch', tab: 'tab', menuitem: 'menu item', listitem: '', dialog: 'dialog',
                    checkbox: 'checkbox', radio: 'radio button', slider: 'slider', link: 'link', button: 'button',
                    option: 'option', textbox: 'edit text' }[r] ?? '';
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'SELECT') return 'list';
    if (tag === 'TEXTAREA') return 'edit text';
    if (tag === 'SUMMARY') return 'expandable';
    if (/^H[1-6]$/.test(tag)) return 'heading level ' + tag[1];
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return { checkbox: 'checkbox', radio: 'radio button', range: 'slider', password: 'password, edit text',
               submit: 'button', button: 'button', file: 'button, choose a file' }[t] || 'edit text';
    }
    return '';
  }

  function stateOf(el) {
    const s = [];
    const tag = el.tagName, type = (el.type || '').toLowerCase();
    const isSwitch = el.getAttribute('role') === 'switch';
    if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) s.push(isSwitch ? (el.checked ? 'on' : 'off') : (el.checked ? 'checked' : 'not checked'));
    else if (el.hasAttribute('aria-checked')) s.push(el.getAttribute('aria-checked') === 'true' ? (isSwitch ? 'on' : 'checked') : (isSwitch ? 'off' : 'not checked'));
    if (el.hasAttribute('aria-pressed')) s.push(el.getAttribute('aria-pressed') === 'true' ? 'pressed' : 'not pressed');
    if (el.hasAttribute('aria-expanded')) s.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
    if (tag === 'SUMMARY' && el.parentElement) s.push(el.parentElement.open ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-selected') === 'true' && el.getAttribute('role') === 'tab') s.push('selected');
    if (tag === 'SELECT' && el.selectedOptions && el.selectedOptions[0]) s.push(squash(el.selectedOptions[0].textContent));
    if (tag === 'INPUT' && type === 'range') s.push(el.getAttribute('aria-valuetext') || el.value);
    else if (tag === 'INPUT' && type === 'password') s.push(el.value ? `${el.value.length} characters typed` : 'blank');
    else if ((tag === 'INPUT' && !/^(checkbox|radio|button|submit|file|hidden)$/.test(type)) || tag === 'TEXTAREA') s.push(el.value ? squash(el.value, 120) : 'blank');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s.push('unavailable');
    if (el.required || el.getAttribute('aria-required') === 'true') s.push('required');
    return s.join(', ');
  }

  function describe(el) {
    // The code editor: Monaco's own text area.
    if (el.closest && el.closest('.monaco-editor')) {
      const app = window.BBApp;
      const line = app ? app.currentLine() : null;
      return `Code editor${line ? `, line ${line} of ${app.lineCount()}` : ''}. ` +
             'Type or paste your code. Press Alt Shift L to read the current line.';
    }
    const parts = [nameOf(el), roleOf(el), stateOf(el)];
    const desc = el.getAttribute('aria-describedby');
    if (desc) parts.push(squash(desc.split(/\s+/).map(id => textOf(document.getElementById(id))).join(' '), 200));
    const t = parts.filter(Boolean).join(', ');
    return t;
  }

  // ── Focus ───────────────────────────────────
  let quietUntil = 0, focusTimer = null;
  document.addEventListener('focusin', (e) => {
    if (!on || Date.now() < quietUntil) return;
    const el = e.target;
    if (!el || el === document.body || el === document.documentElement) return;
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      if (document.activeElement !== el) return;
      const t = describe(el);
      if (t) speak(t, { interrupt: true });
    }, 60);
  });
  // A changed switch, list or slider is read again with its new value.
  document.addEventListener('change', (e) => {
    if (!on) return;
    const el = e.target;
    if (el && el === document.activeElement && /^(INPUT|SELECT)$/.test(el.tagName) && el.type !== 'text' && !el.hasAttribute('data-sr-toggle')) {
      const st = stateOf(el);
      if (st) speak(st, { interrupt: true });
    }
  });

  // ── Live regions (results, errors, toasts) ──
  const REGION = '[aria-live]:not([aria-live="off"]),[role="status"],[role="alert"]';
  const queued = new Map();
  let liveTimer = null;
  function regionOf(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return el ? el.closest(REGION) : null;
  }
  function queueText(region, text, alert) {
    const t = squash(text, 600);
    if (!t) return;
    const prev = queued.get(region);
    if (prev && prev.text.includes(t)) return;
    queued.set(region, { text: prev ? prev.text + ' ' + t : t, alert: alert || (prev && prev.alert) });
    clearTimeout(liveTimer);
    liveTimer = setTimeout(flushLive, 150);
  }
  const lastSaid = new WeakMap();
  function flushLive() {
    const items = [...queued.entries()];
    queued.clear();
    for (const [region, { text, alert }] of items) {
      if (!visible(region) && !region.classList.contains('cb-sr-only')) continue;
      const last = lastSaid.get(region);
      if (last && last.text === text && Date.now() - last.at < 1500) continue;
      lastSaid.set(region, { text, at: Date.now() });
      speak(text, { interrupt: alert });
    }
  }
  const observer = new MutationObserver((muts) => {
    if (!on) return;
    for (const m of muts) {
      const region = regionOf(m.target);
      if (!region || (caption && caption.contains(m.target)) || (help && help.contains(m.target))) continue;
      // The code editor keeps its own announcements for system readers.
      if (region.closest('[aria-hidden="true"], .monaco-editor, .monaco-aria-container')) continue;
      const alert = region.getAttribute('role') === 'alert' || region.getAttribute('aria-live') === 'assertive';
      if (m.type === 'childList') {
        // New messages (a toast, a new result): read only what was added.
        let added = '';
        m.addedNodes.forEach(n => { added += ' ' + textOf(n); });
        queueText(region, added, alert);
      } else if (m.type === 'characterData') {
        queueText(region, textOf(region), alert);
      } else if (m.type === 'attributes' && !m.target.hidden) {
        // A message box that was hidden is now shown.
        queueText(region, textOf(m.target), alert);
      }
    }
  });

  // ── Shortcuts ───────────────────────────────
  const HELP_ALL = [
    ['Alt + Shift + S', 'Turn the BugBeat screen reader on or off'],
    ['Alt + Shift + H', 'List these shortcuts'],
    ['Alt + Shift + W', 'Where am I: the page and the focused item'],
    ['Alt + Shift + Q, or Ctrl', 'Stop reading'],
    ['Tab / Shift + Tab', 'Move to the next or previous item'],
  ];
  const HELP_APP = [
    ['Alt + Shift + E', 'Go to the code editor'],
    ['Alt + Shift + L', 'Read the current line of code and its issue'],
    ['Alt + Shift + N', 'Go to the next issue and read it'],
    ['Alt + Shift + P', 'Go to the previous issue and read it'],
    ['Alt + Shift + R', 'Read the results of the last analysis'],
  ];

  function issueText(b) {
    const hideFixes = document.documentElement.hasAttribute('data-hide-fixes');
    const msg = String(b.message || '').trim();
    let t = `Line ${b.line}, ${b.severity}. ${msg}${msg && !/[.!?]$/.test(msg) ? '.' : ''}`;
    if (!hideFixes && b.suggestion) t += ` How to fix: ${String(b.suggestion).trim().replace(/([^.!?])$/, '$1.')}`;
    if (!hideFixes && b.fix) t += ` Corrected line: ${b.fix}`;
    return t;
  }

  function appCommand(code) {
    const app = window.BBApp;
    if (!app) return false;
    if (code === 'KeyE') {
      const a = document.activeElement;
      if (a && a.closest && a.closest('.monaco-editor')) speak(describe(a), { interrupt: true });
      else app.focusEditor();          // the focus handler reads it
      return true;
    }
    if (code === 'KeyR') {
      speak(app.hasResults() ? app.summary() : 'No results yet. Write or paste code, then press Analyze.', { interrupt: true });
      return true;
    }
    if (code === 'KeyL') {
      const n = app.currentLine();
      const text = app.lineText(n);
      const issue = app.issues().find(b => b.line === n);
      speak(`Line ${n}. ${text.trim() ? text : 'blank'}. ` +
            (issue ? issueText(issue) : (app.hasResults() ? 'No issue on this line.' : '')), { interrupt: true });
      return true;
    }
    if (code === 'KeyN' || code === 'KeyP') {
      const list = app.issues().slice().sort((a, b) => a.line - b.line);
      if (!list.length) { speak(app.hasResults() ? 'No issues found.' : 'No results yet. Press Analyze first.', { interrupt: true }); return true; }
      const cur = app.currentLine();
      let target = code === 'KeyN' ? list.find(b => b.line > cur) : [...list].reverse().find(b => b.line < cur);
      if (!target) target = code === 'KeyN' ? list[0] : list[list.length - 1];
      app.goToLine(target.line);
      const pos = list.indexOf(target) + 1;
      speak(`Issue ${pos} of ${list.length}. ${issueText(target)}`, { interrupt: true });
      return true;
    }
    return false;
  }

  window.addEventListener('keydown', (e) => {
    // Ctrl on its own stops the reading, as in most screen readers.
    if (e.key === 'Control' && !e.altKey && !e.shiftKey && !e.metaKey) { if (on) stop(); return; }
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
    let handled = true;
    switch (e.code) {
      case 'KeyS': toggle(); break;
      case 'KeyH': if (on) openHelp(); else handled = false; break;
      case 'KeyQ': stop(); break;
      case 'KeyW': if (on) speak(`${document.title}. ${document.activeElement && document.activeElement !== document.body ? describe(document.activeElement) : ''}`, { interrupt: true }); else handled = false; break;
      default: handled = on ? appCommand(e.code) : false;
    }
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // ── Shortcut list (Alt+Shift+H) ─────────────
  let help = null, helpReturn = null;
  function openHelp() {
    const rows = HELP_ALL.concat(window.BBApp ? HELP_APP : []);
    if (!help) {
      help = document.createElement('div');
      help.className = 'bb-sr-help';
      help.hidden = true;
      help.innerHTML = `
        <div class="bb-sr-help__card" role="dialog" aria-modal="true" aria-labelledby="bb-sr-help-title">
          <h2 id="bb-sr-help-title">Screen reader shortcuts</h2>
          <table class="bb-sr-help__table"><tbody></tbody></table>
          <p class="bb-sr-help__note">On a Mac, use Option instead of Alt. Using NVDA, Narrator, VoiceOver or TalkBack instead? Turn the BugBeat reader off so the two do not talk over each other.</p>
          <button type="button" class="cb-btn cb-btn--primary bb-sr-help__close">Close</button>
        </div>`;
      document.body.appendChild(help);
      help.addEventListener('click', (e) => { if (e.target === help) closeHelp(); });
      help.querySelector('.bb-sr-help__close').addEventListener('click', closeHelp);
      help.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeHelp(); }
        if (e.key === 'Tab') { e.preventDefault(); help.querySelector('.bb-sr-help__close').focus(); }
      });
    }
    help.querySelector('tbody').innerHTML = rows.map(([k, d]) => `<tr><th scope="row"><kbd>${k}</kbd></th><td>${d}</td></tr>`).join('');
    helpReturn = document.activeElement;
    help.hidden = false;
    quietUntil = Date.now() + 300;
    help.querySelector('.bb-sr-help__close').focus();
    speak('Screen reader shortcuts. ' + rows.map(([k, d]) => `${k.replace(/\+/g, ' ')}: ${d}.`).join(' ') + ' Press Escape to close.', { interrupt: true });
  }
  function closeHelp() {
    if (!help || help.hidden) return;
    help.hidden = true;
    stop();
    if (helpReturn && helpReturn.focus) helpReturn.focus();
  }

  // ── On / off ────────────────────────────────
  function syncControls() {
    document.querySelectorAll('[data-sr-toggle]').forEach(el => {
      if (el.tagName === 'INPUT') el.checked = on;
      else el.setAttribute('aria-pressed', on ? 'true' : 'false');
      el.classList.toggle('is-on', on);
      if (!supported) { el.disabled = true; el.title = 'Speech is not available in this browser'; }
    });
    document.querySelectorAll('[data-sr-rate]').forEach(el => {
      el.value = String(rate);
      el.setAttribute('aria-valuetext', `${Math.round(rate * 100)}%`);
      const out = el.id && document.querySelector(`[data-sr-rate-value="${el.id}"]`);
      if (out) out.textContent = `${Math.round(rate * 100)}%`;
    });
    document.documentElement.toggleAttribute('data-sr-on', on);
  }

  function setOn(v, { greet = true } = {}) {
    if (!supported) return;
    if (v === on) { syncControls(); return; }
    on = v;
    store.set(KEY, on ? 'on' : 'off');
    syncControls();
    if (on) {
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
      if (greet) speak('BugBeat screen reader on. Press Tab to move between items, and Alt Shift H for the shortcuts.', { interrupt: true });
    } else {
      observer.disconnect();
      stop();
      // Said once, directly, so the user knows it is off.
      const u = new SpeechSynthesisUtterance('Screen reader off');
      u.rate = rate; if (voice) u.voice = voice;
      synth.speak(u);
    }
    document.dispatchEvent(new CustomEvent('bb:reader', { detail: { on } }));
  }
  function toggle() { setOn(!on); }

  // ── Controls on the page ────────────────────
  const ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="7" r="1.4" fill="currentColor"/><path d="M7.5 10h9M12 10v4.5M12 14.5l-2.5 4M12 14.5l2.5 4"/></svg>';

  function addButtonIfMissing() {
    // Pages with their own header button (the editor page) keep it.
    if (document.querySelector('.bb-sr-btn')) return;
    const theme = document.getElementById('theme-toggle');
    if (!theme) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cb-btn cb-btn--ghost bb-sr-btn' + (theme.classList.contains('auth-theme-toggle') ? ' bb-sr-btn--fixed' : '');
    b.setAttribute('data-sr-toggle', '');
    b.setAttribute('aria-pressed', 'false');
    b.setAttribute('aria-label', 'Screen reader');
    b.title = 'Screen reader (Alt+Shift+S)';
    b.innerHTML = ICON + '<span class="bb-sr-btn__text">Screen reader</span>';
    theme.parentNode.insertBefore(b, theme);
  }

  function bindControls() {
    document.querySelectorAll('[data-sr-toggle]:not([data-sr-bound])').forEach(el => {
      el.setAttribute('data-sr-bound', '');
      if (el.tagName === 'INPUT') el.addEventListener('change', () => setOn(el.checked));
      else el.addEventListener('click', () => toggle());
    });
    document.querySelectorAll('[data-sr-rate]:not([data-sr-bound])').forEach(el => {
      el.setAttribute('data-sr-bound', '');
      el.addEventListener('input', () => {
        rate = Math.min(1.8, Math.max(0.6, parseFloat(el.value) || 1));
        store.set(RATE_KEY, String(rate));
        syncControls();
      });
      el.addEventListener('change', () => speak(`Speech speed ${Math.round(rate * 100)} percent. This is how fast I will read.`, { interrupt: true }));
    });
    document.querySelectorAll('[data-sr-help]:not([data-sr-bound])').forEach(el => {
      el.setAttribute('data-sr-bound', '');
      el.addEventListener('click', () => { if (!on) setOn(true, { greet: false }); openHelp(); });
    });
    syncControls();
  }

  const css = document.createElement('style');
  css.textContent = `
    .bb-sr-btn { display: inline-flex; align-items: center; gap: .35rem; }
    .bb-sr-btn svg { flex: none; }
    .bb-sr-btn.is-on { color: var(--accent, #1de4a8); border-color: var(--accent, #1de4a8); }
    .bb-sr-btn--fixed { position: fixed; top: 1rem; right: 4.25rem; z-index: 2; }
    @media (max-width: 640px) { .bb-sr-btn__text { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; } }
    .bb-sr-caption { position: fixed; left: 1rem; bottom: 1rem; z-index: 10000; max-width: min(560px, calc(100vw - 2rem));
      padding: .55rem .8rem; border-radius: 10px; background: rgba(10, 12, 16, .92); color: #fff; font: 500 .9rem/1.4 system-ui, sans-serif;
      box-shadow: 0 6px 24px rgba(0,0,0,.35); pointer-events: none; }
    .bb-sr-caption[hidden] { display: none; }
    .bb-sr-help { position: fixed; inset: 0; z-index: 10001; display: grid; place-items: center; background: rgba(0,0,0,.55); padding: 1rem; }
    .bb-sr-help[hidden] { display: none; }
    .bb-sr-help__card { background: var(--bg-panel, #15171c); color: var(--text, #e8e8e8); border: 1px solid var(--border, #2a2d35);
      border-radius: 14px; padding: 1.25rem 1.4rem; width: min(560px, 100%); max-height: 90vh; overflow: auto; }
    .bb-sr-help__card h2 { margin: 0 0 .8rem; font-size: 1.15rem; }
    .bb-sr-help__table { width: 100%; border-collapse: collapse; font-size: .92rem; }
    .bb-sr-help__table th, .bb-sr-help__table td { text-align: left; padding: .4rem .5rem; border-bottom: 1px solid var(--border, #2a2d35); vertical-align: top; }
    .bb-sr-help__table th { white-space: nowrap; font-weight: 600; }
    .bb-sr-help kbd { font: inherit; }
    .cb-issue--current { outline: 2px solid var(--accent, #1de4a8); outline-offset: 2px; }
    .cb-sr-rate { display: inline-flex; align-items: center; gap: .5rem; }
    #sr-settings [data-sr-help] { align-self: flex-start; width: auto; justify-self: start; }
    .bb-sr-help__note { font-size: .85rem; opacity: .8; margin: .9rem 0; }
  `;

  function init() {
    document.head.appendChild(css);
    addButtonIfMissing();
    bindControls();
    if (on) {
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
      speak(`${document.title}. Screen reader on. Alt Shift H lists the shortcuts.`);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.BBReader = {
    isOn: () => on,
    supported,
    setOn: (v) => setOn(!!v),
    toggle,
    speak: (t, o) => speak(t, o),
    stop,
    // For code that moves the focus itself and reads its own message.
    suppressFocus(ms = 300) { quietUntil = Date.now() + ms; },
    bind: bindControls,
    openHelp,
  };
})();
