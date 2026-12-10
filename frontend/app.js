/* ═══════════════════════════════════════════════
   CODEBEAT — app.js
   Monaco Editor + Tone.js multi-layer music +
   Web Audio API file upload + Gemini analysis
═══════════════════════════════════════════════ */

// Auto-detects environment: Live Server / localhost keeps hitting your local
// backend for development, while the deployed Vercel site talks to Render —
// so you don't have to hand-edit this every time you switch between the two.
const BACKEND_URL =
  (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    ? 'http://localhost:3000'
    : 'https://bugbeat.onrender.com';

// ── Audio output buffering ─────────────────────
// Browsers default to the smallest audio buffer ('interactive' latency),
// meant for games and instruments that must respond instantly. On a busy
// laptop, or with Bluetooth/USB audio, that small buffer can run dry: the
// audio clock falls behind and the sound drops out for a while even though
// the music is still being generated. BugBeat only plays background music,
// so it asks for the larger 'playback' buffer instead — sound starts a
// fraction of a second later, but plays through without gaps. This has to
// run before any instrument is created (they're built when Play is pressed).
// Note: after this, use Tone.getTransport() / Tone.getDestination(), not
// Tone.Transport / Tone.Destination — those still point at the old context.
if (window.Tone) {
  try {
    Tone.setContext(new Tone.Context({ latencyHint: 'playback', lookAhead: 0.15 }));
  } catch (e) {
    console.warn('Could not switch audio to playback buffering:', e.message);
  }
}

// ── Auth guard ─────────────────────────────────
// Redirect to login if not logged in
const cbToken = localStorage.getItem('cb_token');
const cbUser  = JSON.parse(localStorage.getItem('cb_user') || 'null');

if (!cbToken || !cbUser) {
  window.location.href = 'landing.html';
}

// Show user greeting + logout
const userGreeting = document.getElementById('user-greeting');
const logoutBtn    = document.getElementById('logout-btn');

if (userGreeting) userGreeting.textContent = cbUser?.username || '';

// Show admin link only for admins
const adminLink = document.getElementById('admin-link');
if (adminLink && cbUser?.role === 'admin') adminLink.hidden = false;
// #admin-link used to be an <a href="admin.html">, styled to look like a
// button via the same .cb-btn classes every other header control uses —
// it's a real <button> now for consistency, so it navigates via JS
// instead of a native href.
if (adminLink) {
  adminLink.addEventListener('click', () => {
    window.location.href = 'admin.html';
  });
}

// Logout (with its "Log out?" confirmation) is handled in logout.js.

// Helper: auth headers for protected routes
function authHeaders() {
  return {
    'Content-Type':  'application/json',
    'Authorization': `Bearer ${cbToken}`
  };
}

// ── Bug report ───────────────────────────────────
const bugreportFab      = document.getElementById('bugreport-fab');
const bugreportModal    = document.getElementById('bugreport-modal');
const bugreportClose    = document.getElementById('bugreport-close-btn');
const bugreportCancel   = document.getElementById('bugreport-cancel-btn');
const bugreportSubmit   = document.getElementById('bugreport-submit-btn');
const bugreportTextarea = document.getElementById('bugreport-description');
const bugreportMsg      = document.getElementById('bugreport-msg');

function openBugReportModal() {
  if (!bugreportModal) return;
  bugreportTextarea.value = '';
  bugreportMsg.hidden = true;
  bugreportMsg.className = 'cb-bugreport-modal__msg';
  bugreportModal.hidden = false;
  bugreportTextarea.focus();
}

function closeBugReportModal() {
  if (bugreportModal) bugreportModal.hidden = true;
}

if (bugreportFab)    bugreportFab.addEventListener('click', openBugReportModal);
if (bugreportClose)  bugreportClose.addEventListener('click', closeBugReportModal);
if (bugreportCancel) bugreportCancel.addEventListener('click', closeBugReportModal);
if (bugreportModal) {
  // Click on the dark overlay (outside the box) also closes it
  bugreportModal.addEventListener('click', e => {
    if (e.target === bugreportModal) closeBugReportModal();
  });
}

if (bugreportSubmit) {
  bugreportSubmit.addEventListener('click', async () => {
    const description = bugreportTextarea.value.trim();
    if (!description) {
      bugreportMsg.textContent = 'Please describe the bug before submitting.';
      bugreportMsg.className = 'cb-bugreport-modal__msg cb-bugreport-modal__msg--error';
      bugreportMsg.hidden = false;
      return;
    }

    bugreportSubmit.disabled    = true;
    bugreportSubmit.textContent = 'Submitting…';

    try {
      const res  = await fetch(`${BACKEND_URL}/bug-reports`, {
        method  : 'POST',
        headers : authHeaders(),
        body    : JSON.stringify({ description, page_context: window.location.pathname })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not submit bug report.');

      bugreportMsg.textContent = data.message || 'Thanks — your bug report has been submitted.';
      bugreportMsg.className = 'cb-bugreport-modal__msg cb-bugreport-modal__msg--success';
      bugreportMsg.hidden = false;
      if (window.toast) toast('Bug report sent. Thank you!', 'success');
      setTimeout(closeBugReportModal, 1500);
    } catch (err) {
      if (window.toast) toast(err.message, 'error');
      bugreportMsg.textContent = err.message;
      bugreportMsg.className = 'cb-bugreport-modal__msg cb-bugreport-modal__msg--error';
      bugreportMsg.hidden = false;
    } finally {
      bugreportSubmit.disabled    = false;
      bugreportSubmit.textContent = 'Submit Report';
    }
  });
}

// ── Notifications ───────────────────────────────
// GET /notifications, PATCH /notifications/:id/read and PATCH
// /notifications/read-all already existed on the backend (a signup and
// every completed analysis both insert a row) with nothing in the UI
// ever calling them — this bell + dropdown is that missing frontend.
const notifBtn      = document.getElementById('notif-btn');
const notifBadge    = document.getElementById('notif-badge');
const notifDropdown = document.getElementById('notif-dropdown');
const notifWrap     = document.getElementById('notif-wrap');
const notifList     = document.getElementById('notif-list');
const notifMarkAll  = document.getElementById('notif-mark-all');

let notifications = [];

function timeAgo(dateStr) {
  const diffMs = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1)  return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)  return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7)  return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

function renderNotifications() {
  if (!notifList) return;
  if (!notifications.length) {
    notifList.innerHTML = '<div class="cb-notif__empty">No notifications yet.</div>';
  } else {
    notifList.innerHTML = '';
    notifications.forEach(n => {
      const item = document.createElement('div');
      item.className = 'cb-notif__item' + (n.is_read ? '' : ' cb-notif__item--unread');
      item.setAttribute('role', 'menuitem');
      item.tabIndex = 0;

      if (!n.is_read) {
        const unread = document.createElement('span');
        unread.className = 'cb-sr-only';
        unread.textContent = 'Unread: ';
        item.appendChild(unread);
      }

      const msg = document.createElement('span');
      msg.className = 'cb-notif__item-msg';
      // Broadcasts are stored as "title\nmessage"; show them on one line.
      msg.textContent = String(n.message || '').replace(/\s*\n\s*/, ' — ');

      const time = document.createElement('span');
      time.className = 'cb-notif__item-time';
      time.textContent = timeAgo(n.created_at);

      item.append(msg, time);
      // Opens the notification in the full view (notif-view.js), which
      // also marks it read.
      const open = () => {
        closeNotifDropdown();
        if (window.openNotification) openNotification(n);
        else markNotificationRead(n.id);
      };
      item.addEventListener('click', open);
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
      notifList.appendChild(item);
    });
  }

  const unreadCount = notifications.filter(n => !n.is_read).length;
  if (notifBadge) {
    if (unreadCount > 0) {
      notifBadge.textContent = unreadCount > 9 ? '9+' : String(unreadCount);
      notifBadge.hidden = false;
    } else {
      notifBadge.hidden = true;
    }
  }
  if (notifMarkAll) notifMarkAll.disabled = unreadCount === 0;
  notifBtn?.setAttribute('aria-label',
    unreadCount ? `Notifications, ${unreadCount} unread` : 'Notifications');
}

async function fetchNotifications() {
  // Always re-render, on success, a server error, or the backend being
  // unreachable — otherwise a failed fetch (e.g. backend not running)
  // leaves the badge/button/list stuck in whatever the HTML happened
  // to start in, rather than the empty-and-disabled state they should
  // show for zero known notifications.
  try {
    const res  = await fetch(`${BACKEND_URL}/notifications`, { headers: authHeaders() });
    const data = await res.json();
    notifications = (res.ok && Array.isArray(data.notifications)) ? data.notifications : [];
  } catch (err) {
    console.warn('Could not load notifications:', err.message);
    notifications = [];
  }
  renderNotifications();
}

async function markNotificationRead(id) {
  const target = notifications.find(n => n.id === id);
  if (!target || target.is_read) return;
  target.is_read = 1;
  renderNotifications(); // optimistic — don't make the click wait on a round trip
  try {
    const res = await fetch(`${BACKEND_URL}/notifications/${id}/read`, {
      method:  'PATCH',
      headers: authHeaders()
    });
    if (!res.ok) throw new Error('Failed to mark as read');
  } catch (err) {
    console.warn('Could not mark notification as read:', err.message);
  }
}

if (notifMarkAll) {
  notifMarkAll.addEventListener('click', async () => {
    if (!notifications.some(n => !n.is_read)) return;
    notifications.forEach(n => { n.is_read = 1; });
    renderNotifications();
    try {
      const res = await fetch(`${BACKEND_URL}/notifications/read-all`, {
        method:  'PATCH',
        headers: authHeaders()
      });
      if (!res.ok) throw new Error('Failed to mark all as read');
      if (window.toast) toast('All notifications marked as read.', 'success', { key: 'notif' });
    } catch (err) {
      console.warn('Could not mark all notifications as read:', err.message);
      if (window.toast) toast('Could not mark the notifications as read.', 'error', { key: 'notif' });
    }
  });
}

function closeNotifDropdown() {
  if (!notifDropdown || notifDropdown.hidden) return;
  notifDropdown.hidden = true;
  notifBtn?.setAttribute('aria-expanded', 'false');
}

const notifViewAll = document.getElementById('notif-view-all');
if (notifViewAll) {
  notifViewAll.addEventListener('click', () => {
    closeNotifDropdown();
    if (window.openAllNotifications) openAllNotifications();
  });
}

if (notifBtn && notifDropdown && notifWrap) {
  // No stopPropagation here: the ☰ menu closes itself on any click
  // outside it (menu.js), and stopping this click kept it open on top of
  // this dropdown. Clicks inside #notif-wrap are ignored by the
  // close-on-outside-click listener below anyway.
  notifBtn.addEventListener('click', () => {
    const isOpen = !notifDropdown.hidden;
    notifDropdown.hidden = isOpen;
    notifBtn.setAttribute('aria-expanded', String(!isOpen));
    if (!isOpen) {
      if (window.keepInView) keepInView(notifDropdown); // don't let it hang off the screen edge
      fetchNotifications(); // refresh right as it opens
    }
  });
  document.addEventListener('click', (e) => {
    if (!notifDropdown.hidden && !notifWrap.contains(e.target)) {
      notifDropdown.hidden = true;
      notifBtn.setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !notifDropdown.hidden) {
      notifDropdown.hidden = true;
      notifBtn.setAttribute('aria-expanded', 'false');
    }
  });
}

// Populate the unread badge as soon as the page loads, without waiting
// for the dropdown to be opened.
fetchNotifications();

// ── DOM refs ───────────────────────────────────
const langSelect     = document.getElementById('lang-select');
const analyzeBtn     = document.getElementById('analyze-btn');
const runBtn         = document.getElementById('run-btn');
const outputPanel    = document.getElementById('output-panel');
const outputBody     = document.getElementById('output-body');
const outputStatus   = document.getElementById('output-status');
const outputMeta     = document.getElementById('output-meta');
const outputCloseBtn = document.getElementById('output-close-btn');
const outputMinBtn   = document.getElementById('output-min-btn');
const clearBtn       = document.getElementById('clear-btn');
const exportCodeBtn  = document.getElementById('export-code-btn');
const demoSelect     = document.getElementById('demo-select');
const lineCount      = document.getElementById('line-count');
const errorBanner    = document.getElementById('error-banner');
const errorBannerMsg = document.getElementById('error-banner-msg');
const sequencer      = document.getElementById('sequencer');
const playBtn        = document.getElementById('play-btn');
const stopBtn        = document.getElementById('stop-btn');
const bpmRange       = document.getElementById('bpm-range');
const bpmVal         = document.getElementById('bpm-val');

// The BPM slider is fully custom-styled (see style.css), so the
// "filled" green portion up to the thumb isn't drawn by the browser
// automatically anymore — recompute it as a gradient on every change.
function updateRangeFill(range) {
  const min = parseFloat(range.min) || 0;
  const max = parseFloat(range.max) || 100;
  const val = parseFloat(range.value) || min;
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  range.style.setProperty('--bpm-fill', `${pct}%`);
}
function updateBpmFill() { updateRangeFill(bpmRange); }
updateBpmFill();
const progressFill   = document.getElementById('progress-fill');
const currentLine    = document.getElementById('current-line');
const issueList      = document.getElementById('issue-list');
const issueCount     = document.getElementById('issue-count');
// The panels' starting text, put back when the user presses Clear.
const ISSUES_EMPTY_HTML    = issueList?.innerHTML || '';
const SEQUENCER_EMPTY_HTML = sequencer?.innerHTML || '';
const mlComplexityEl = document.getElementById('ml-complexity');
const mlUnavailableEl= document.getElementById('ml-complexity-unavailable');
const mlLockedEl     = document.getElementById('ml-complexity-locked');
const mlRiskBadge    = document.getElementById('ml-risk-badge');
const mlScore        = document.getElementById('ml-score');
const mlLang         = document.getElementById('ml-lang');
const mlSummary      = document.getElementById('ml-summary');
const musicStatus    = document.getElementById('music-status');
const styleSelect    = document.getElementById('style-select');
const audioUpload    = document.getElementById('audio-upload');
const audioLabel     = document.getElementById('audio-label');
const audioRemoveBtn = document.getElementById('audio-remove-btn');

// ── Monaco instance ────────────────────────────
let monacoEditor = null;

function getCode() {
  return monacoEditor ? monacoEditor.getValue() : '';
}

function setCode(code, lang = 'javascript') {
  if (!monacoEditor) return;
  const langId = lang === 'auto' ? 'javascript' : lang === 'cpp' ? 'cpp' : lang;
  monaco.editor.setModelLanguage(monacoEditor.getModel(), langId);
  monacoEditor.setValue(code);
  monacoEditor.setScrollPosition({ scrollTop: 0 });
}

// Display names for the language list values.
const LANG_LABELS = {
  javascript: 'JavaScript', python: 'Python', typescript: 'TypeScript',
  java: 'Java', c: 'C', cpp: 'C++', kotlin: 'Kotlin', php: 'PHP'
};

function getMonacoLang(lang) {
  const map = { javascript: 'javascript', python: 'python', typescript: 'typescript',
                java: 'java', c: 'c', cpp: 'cpp', kotlin: 'kotlin', php: 'php',
                // no longer in the list, but older History sessions may use them
                rust: 'rust', go: 'go', auto: 'javascript' };
  return map[lang] || 'javascript';
}

// ── Monaco decorations (highlight error lines) ─
// The line tints and symbols are styled from the CSS colours (see the
// style added after the editor loads); the scrollbar and minimap marks
// need real colour values, so they are read from the same variables.
let decorations = [];
let decoratedLines = [];
function cssColor(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
}
function highlightEditorLines(lines) {
  decoratedLines = lines || [];
  if (!monacoEditor) return;
  const mark = {
    warning:  cssColor('--warning',  '#d9921e'),
    error:    cssColor('--error',    '#d45a30'),
    critical: cssColor('--critical', '#d43c3c'),
  };
  const newDecorations = lines
    .filter(l => l.severity !== 'clean')
    .map(l => ({
      range: new monaco.Range(l.line, 1, l.line, 1),
      options: {
        isWholeLine: true,
        className: `monaco-line-${l.severity}`,
        glyphMarginClassName: `monaco-glyph-${l.severity}`,
        overviewRuler: {
          color: mark[l.severity] || mark.warning,
          position: monaco.editor.OverviewRulerLane.Right
        },
        minimap: {
          color: mark[l.severity] || mark.warning,
          position: monaco.editor.MinimapPosition.Inline
        }
      }
    }));
  decorations = monacoEditor.deltaDecorations(decorations, newDecorations);
}

function highlightActiveLine(lineNum) {
  if (!monacoEditor) return;
  monacoEditor.revealLineInCenterIfOutsideViewport(lineNum);
}

function clearDecorations() {
  decoratedLines = [];
  if (!monacoEditor) return;
  decorations = monacoEditor.deltaDecorations(decorations, []);
}

// Theme or colour vision mode changed (appearance.js): redraw the marks.
document.addEventListener('bb:colors', () => {
  if (decoratedLines.length) highlightEditorLines(decoratedLines);
});

// ── State ──────────────────────────────────────
let beatData     = [];
// The code as it was at the last Analyze. Run works only on analyzed code:
// editing the code locks Run again until the next Analyze.
let analyzedCode = null;
let isPlaying    = false;
// True when the plan hides the AI-generated corrected lines (Free).
let fixesLocked  = false;
// Paused (not stopped): the next Play continues from the same code line,
// and from the same point in the music when the music source is unchanged.
let isPaused     = false;
let playMode     = null;   // 'track' (uploaded song) or 'synth' (generated music)
let playIndex    = 0;
let playTimer    = null;
let currentStyle = null;
let toneLoop     = null;
let chordIndex   = 0;
let synthsReady  = false;
let magentaGroove = null;   // { drums, lead, temperature, risk } from magenta.js, or null
let grooveRequest = 0;      // ignores Magenta results that arrive after a newer request
let lastRisk      = null;   // risk level of the latest analysis

// ── Audio file state ───────────────────────────
let audioContext   = null;
let audioBuffer    = null;
// Tempo of the uploaded track (detectTempo), and the speed change from the
// error effects. The BPM slider then sets the track's speed: slider BPM ÷
// trackBpm (so at the track's own tempo it plays at normal speed).
let trackBpm       = null;
let audioFxRate    = 1;
let audioSource    = null;
let audioGain      = null;
let audioDistNode  = null;
let audioMuffle    = null;     // low-pass filter on the uploaded track (SEVERITY_FX cutoff)
let uploadedFile   = null;
let currentTrackName = null;   // name of the uploaded/saved track in use
let audioAnalyser  = null;     // level meter on the uploaded track

// Longest track that can be loaded. The browser unpacks the whole song
// into memory to apply the error effects (about 20 MB per minute), so
// very long files could crash the tab.
const MAX_TRACK_SECONDS = 10 * 60;

// ── Tone.js nodes ──────────────────────────────
let bassSynth, padSynth, melodySynth, leadSynth;
let kickSynth, snareSynth, hihatSynth, openHihatSynth;
let reverb, chorus, distortion, pitchShift, limiter, muffle;
let fxGain;   // turns the distorted synths down so errors aren't louder (applyFx)

// ── Default style ──────────────────────────────
const DEFAULT_STYLE = {
  name: 'Default Chill',
  description: 'A warm lo-fi vibe to get you started',
  bpm: 85,
  oscillatorType: 'triangle',
  scale: ['C3','Eb3','F3','G3','Bb3','C4','Eb4','F4','G4','Bb4'],
  chordProgression: [
    ['C3','Eb3','G3','Bb3'],
    ['Bb2','D3','F3','Ab3'],
    ['Ab2','C3','Eb3','G3'],
    ['G2','Bb2','D3','F3']
  ],
  bassLine:  ['C2','C2','Bb1','Bb1','Ab1','Ab1','G1','G1'],
  padChords: [['C4','Eb4','G4'],['Bb3','D4','F4'],['Ab3','C4','Eb4'],['G3','Bb3','D4']],
  leadNotes: ['G4','Bb4','C5','Eb5','F5','G5','Bb5','C6'],
  chordMap: {
    clean:    ['C4','G4'],
    warning:  ['Bb3','F4'],
    error:    ['Eb3','Bb3'],
    critical: ['C3','Gb3']
  },
  envelope:   { attack: 0.05, decay: 0.3, sustain: 0.4, release: 0.8 },
  reverbWet:  0.45,
  chorusWet:  0.25,
  volume:     -14,
  loopPattern: {
    kick:    [1,0,0,0,1,0,0,0,1,0,0,0,1,0,0,0],
    snare:   [0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,0],
    hihat:   [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1],
    openHat: [0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,1]
  },
  drumKit: {
    kickPitchDecay: 0.06,
    kickOctaves: 8,
    snareNoiseType: 'white',
    hihatFrequency: 400,
    hihatDecay: 0.04
  }
};

// ── Severity FX ────────────────────────────────
// A flagged line sounds muffled (a low-pass filter closes further for
// worse lines), dips slightly in pitch, and, for errors and critical
// issues only, gets a light grit. The earcon (playEarcon) marks the line
// with 1, 2 or 3 soft falling tones.
//   cutoff  low-pass frequency in Hz at the standard (50%) level
const SEVERITY_FX = {
  clean:    { distortion: 0,    pitchShift: 0,  rateMult: 1.0,  distWet: 0,    cutoff: 20000, stayMs: 300  },
  warning:  { distortion: 0,    pitchShift: -1, rateMult: 0.98, distWet: 0,    cutoff: 2400,  stayMs: 700  },
  error:    { distortion: 0.12, pitchShift: -2, rateMult: 0.95, distWet: 0.15, cutoff: 1200,  stayMs: 1000 },
  critical: { distortion: 0.25, pitchShift: -3, rateMult: 0.9,  distWet: 0.3,  cutoff: 650,   stayMs: 1500 }
};
const OPEN_CUTOFF = 20000;

// Low-pass frequency for a severity at the current Error sound level:
// moves between fully open (20 kHz) and the severity's cutoff on a
// logarithmic scale, so the slider changes it evenly to the ear.
function muffleCutoff(severity, amount) {
  const target = (SEVERITY_FX[severity] || SEVERITY_FX.clean).cutoff;
  return Math.max(300, OPEN_CUTOFF * Math.pow(target / OPEN_CUTOFF, Math.min(1.2, amount)));
}

// ── Error sound level (slider in the Playback panel) ──
// How strongly flagged lines change the music, as a percentage:
//   amount  scales the distortion (and, below 1, the pitch drop)
//   accent  strength (0–1) of the extra chord/drum hits on flagged lines
// 50% is the standard effect; the default is 40%. 0% is the gentlest
// setting, not silence, so a flagged line can always be heard (the
// earcon still plays). Saved on this browser; read on every
// beat, so a change applies at once.
const ERROR_SOUND_KEY     = 'cb-error-sound';
const ERROR_SOUND_DEFAULT = 40;
// Choices saved by the earlier Low / Medium / High control.
const ERROR_SOUND_OLD = { low: 25, medium: 50, high: 100 };

function errorSoundPercent() {
  let saved = null;
  try { saved = localStorage.getItem(ERROR_SOUND_KEY); } catch (e) {}
  if (saved !== null && Object.hasOwn(ERROR_SOUND_OLD, saved)) return ERROR_SOUND_OLD[saved];
  const n = parseFloat(saved);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : ERROR_SOUND_DEFAULT;
}

function errorSoundLevel() {
  const p = errorSoundPercent();
  // Straight lines between 0% (0.2, 0.15), 50% (1.0, 0.55) and 100% (1.15, 0.8).
  if (p <= 50) {
    const t = p / 50;
    return { amount: 0.2 + 0.8 * t, accent: 0.15 + 0.4 * t };
  }
  const t = (p - 50) / 50;
  return { amount: 1 + 0.15 * t, accent: 0.55 + 0.25 * t };
}

// The slider under BPM sets the percentage.
const errorSoundRange = document.getElementById('error-sound-range');
const errorSoundVal   = document.getElementById('error-sound-val');
if (errorSoundRange) {
  const showErrorSound = () => {
    const label = `${errorSoundRange.value}%`;
    if (errorSoundVal) errorSoundVal.textContent = label;
    errorSoundRange.setAttribute('aria-valuetext', label);
    updateRangeFill(errorSoundRange);
  };
  errorSoundRange.value = Math.round(errorSoundPercent());
  showErrorSound();
  errorSoundRange.addEventListener('input', () => {
    showErrorSound();
    try { localStorage.setItem(ERROR_SOUND_KEY, errorSoundRange.value); } catch (e) {}
  });
}

// Distortion makes the sound louder (it squares the wave off). To keep
// errors sounding broken but not louder, the synths are turned down by
// this much while a flagged line plays.
// (Values measured in the browser with the built-in music styles.)
// With the milder effect (mostly muffling, little distortion) only a
// small reduction is needed. Measured in the browser at the default 40%:
// flagged lines come out within about 1 dB of a clean line.
const FX_LEVEL = { clean: 1, warning: 1, error: 0.8, critical: 0.65 };

// For an uploaded track the boost depends on how loud the song itself is
// (quiet passages get boosted far more), so it is measured instead: the
// track's level is read just before and just after the distortion, and
// the volume is turned down by the difference (see startAudioLeveler).
const AUDIO_BASE_GAIN = 0.75;
let audioPreMeter = null, audioPostMeter = null, audioLevelTimer = null;

function rmsOf(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

// Every 40 ms while an uploaded track plays: volume = base level × (level
// before distortion ÷ level after it), so a distorted line is about as
// loud as the clean song. Smoothed so it never jumps.
function startAudioLeveler() {
  stopAudioLeveler();
  const pre = new Float32Array(1024), post = new Float32Array(1024);
  audioLevelTimer = setInterval(() => {
    if (!audioGain || !audioPreMeter || !audioPostMeter) return;
    const inRms  = rmsOf(audioPreMeter, pre);
    const outRms = rmsOf(audioPostMeter, post);
    if (inRms < 0.003 || outRms < 0.003) return;          // silence: leave as is
    const ratio  = Math.min(1, Math.max(0.08, inRms / outRms));
    audioGain.gain.setTargetAtTime(AUDIO_BASE_GAIN * ratio, audioContext.currentTime, 0.03);
  }, 40);
}
function stopAudioLeveler() {
  clearInterval(audioLevelTimer);
  audioLevelTimer = null;
}

// ═══════════════════════════════════════════════
// AUDIO FILE UPLOAD
// ═══════════════════════════════════════════════
// Decodes a track and makes it the backing track. Used for a freshly
// picked file and for a saved track from "My tracks" (tracks.js).
// Returns true if the audio could be decoded.
async function useAudioTrack(arrayBuffer, name) {
  try {
    // Same larger 'playback' buffer for uploaded tracks (see above).
    audioContext = audioContext || new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
    const decoded = await audioContext.decodeAudioData(arrayBuffer);
    if (decoded.duration > MAX_TRACK_SECONDS) {
      showTooLongNotice(name, decoded.duration);
      return false;
    }
    audioBuffer = decoded;
    if (!isPlaying) trackPos = 0;
    currentTrackName = name;
    audioLabel.textContent = `🎵 ${name}`;
    audioRemoveBtn.hidden  = false;
    // The slider starts at the track's own tempo (normal speed).
    const detected = detectTempo(decoded);
    trackBpm = Math.min(200, Math.max(60, detected || parseInt(bpmRange.value, 10)));
    bpmRange.value = trackBpm;
    bpmVal.textContent = trackBpm;
    updateBpmFill();
    if (audioSource) setTrackRate(audioFxRate * trackSpeed());
    setMusicStatus(`✅ "${name}" loaded${detected ? ` (about ${detected} BPM)` : ''} — replaces the synthesized music; ` +
                   'the BPM slider changes its speed', 'ok');
    updateNowPlaying();
    if (window.toast) toast(`"${name}" is now the backing track${detected ? ` (about ${detected} BPM)` : ''}.`, 'success', { key: 'track' });
    return true;
  } catch(err) {
    setMusicStatus('⚠ Could not decode audio file. Try an MP3 or WAV.', 'error');
    if (window.toast) toast('Could not play that audio file. Try an MP3 or WAV.', 'error', { key: 'track' });
    return false;
  }
}

function formatMinutes(sec) {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function showTooLongNotice(name, seconds) {
  showNotice({
    title: 'Song is too long',
    message: `"${name}" is ${formatMinutes(seconds)} long. BugBeat can play songs up to ${MAX_TRACK_SECONDS / 60} minutes. ` +
             'Please choose a shorter song or trim this one.'
  });
}

// Reads just the file's length (without unpacking the whole song), so a
// too-long file is turned away before it can use up the browser's memory.
// Resolves to the length in seconds, or null if the browser can't tell.
function getAudioDuration(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const probe = new Audio();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      probe.removeAttribute('src');
      resolve(value);
    };
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => done(Number.isFinite(probe.duration) ? probe.duration : null);
    probe.onerror = () => done(null);
    setTimeout(() => done(null), 5000);
    probe.src = url;
  });
}

if (audioUpload) {
  audioUpload.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const seconds = await getAudioDuration(file);
    if (seconds && seconds > MAX_TRACK_SECONDS) {
      showTooLongNotice(file.name, seconds);
      audioUpload.value = '';
      return;
    }
    uploadedFile = file;
    const ok = await useAudioTrack(await file.arrayBuffer(), file.name);
    // Also keep it in the user's saved tracks (tracks.js).
    if (ok && window.saveTrackToAccount) saveTrackToAccount(file);
    // Clear the picker so choosing the same file again still works (e.g.
    // re-uploading a song after deleting a saved track to make room).
    audioUpload.value = '';
  });
}

if (audioRemoveBtn) {
  audioRemoveBtn.addEventListener('click', () => {
    uploadedFile = null; audioBuffer = null; currentTrackName = null; trackBpm = null;
    // Back to the music style's tempo.
    if (currentStyle) {
      bpmRange.value = currentStyle.bpm;
      bpmVal.textContent = currentStyle.bpm;
      updateBpmFill();
    }
    audioUpload.value = '';
    audioLabel.textContent = 'Upload audio';
    audioRemoveBtn.hidden  = true;
    setMusicStatus('Audio removed — using synthesized music', '');
    if (window.toast) toast('Track removed. Using the generated music again.', 'info', { key: 'track' });
    stopAudioFile();
    if (window.markActiveTrack) markActiveTrack(null);
    updateNowPlaying();
  });
}

// Estimates an audio buffer's tempo in BPM (60–200), or null.
function detectTempo(buffer) {
  const sr = buffer.sampleRate, chans = buffer.numberOfChannels;
  const len = Math.min(buffer.length, Math.floor(sr * 60));   // first minute is enough
  const hop = 256, frames = Math.floor(len / hop), fps = sr / hop;
  if (frames < fps * 6) return null;                           // under ~6 s: too short to tell
  const data = Array.from({ length: chans }, (_, c) => buffer.getChannelData(c));
  // Loudness per frame, then how much it jumps up (where beats start).
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) {
      let v = 0;
      for (let c = 0; c < chans; c++) v += data[c][i];
      s += v * v;
    }
    env[f] = Math.log1p(100 * Math.sqrt(s / hop));
  }
  const onset = new Float32Array(frames);
  let mean = 0;
  for (let f = 1; f < frames; f++) { onset[f] = Math.max(0, env[f] - env[f - 1]); mean += onset[f]; }
  mean /= frames;
  for (let f = 0; f < frames; f++) onset[f] -= mean;
  // The beat spacing is the lag where the onsets line up best with themselves.
  const minLag = Math.floor(fps * 60 / 200), maxLag = Math.ceil(fps * 60 / 60);
  const corr = new Float32Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let f = lag; f < frames; f++) s += onset[f] * onset[f - lag];
    corr[lag] = s;
  }
  let best = -Infinity, bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = 60 * fps / lag;
    const w = Math.exp(-0.5 * Math.log2(bpm / 120) ** 2);      // prefer the usual tempo range
    if (corr[lag] * w > best) { best = corr[lag] * w; bestLag = lag; }
  }
  if (!bestLag || corr[bestLag] <= 0) return null;
  // A strong match at half the spacing means the real beat is twice as fast.
  const half = Math.round(bestLag / 2);
  if (half >= minLag && corr[half] >= 0.7 * corr[bestLag]) bestLag = half;
  const a = corr[bestLag - 1], b = corr[bestLag], c = corr[bestLag + 1];
  const shift = (a - 2 * b + c) ? 0.5 * (a - c) / (a - 2 * b + c) : 0;
  return Math.round(60 * fps / (bestLag + Math.max(-0.5, Math.min(0.5, shift))));
}

// Speed of the uploaded track set by the BPM slider (0.5× to 2×).
function trackSpeed() {
  if (!audioBuffer || !trackBpm) return 1;
  return Math.min(2, Math.max(0.5, parseInt(bpmRange.value, 10) / trackBpm));
}

function playAudioFile(offset = 0) {
  if (!audioBuffer || !audioContext) return;
  stopAudioFile();
  audioContext.resume();
  audioGain     = audioContext.createGain();
  audioGain.gain.value = AUDIO_BASE_GAIN;
  audioDistNode = audioContext.createWaveShaper();
  audioDistNode.curve      = makeDistortionCurve(0);
  audioDistNode.oversample = '4x';
  audioSource              = audioContext.createBufferSource();
  audioSource.buffer       = audioBuffer;
  audioSource.loop         = true;
  audioFxRate              = 1;
  audioSource.playbackRate.value = trackSpeed();
  audioMuffle = audioContext.createBiquadFilter();
  audioMuffle.type = 'lowpass';
  audioMuffle.frequency.value = OPEN_CUTOFF;
  audioMuffle.Q.value = 0.7;
  audioSource.connect(audioDistNode);
  audioDistNode.connect(audioMuffle);
  audioMuffle.connect(audioGain);
  // Level meters before and after the distortion (startAudioLeveler).
  audioPreMeter  = audioContext.createAnalyser();  audioPreMeter.fftSize  = 1024;
  audioPostMeter = audioContext.createAnalyser();  audioPostMeter.fftSize = 1024;
  audioSource.connect(audioPreMeter);
  audioMuffle.connect(audioPostMeter);
  audioGain.connect(trackThemeInput());
  // Level meter for the waveform pulse (see startWavePulse).
  audioAnalyser = audioContext.createAnalyser();
  audioAnalyser.fftSize = 1024;
  audioGain.connect(audioAnalyser);
  const dur = audioBuffer.duration || 0;
  const start = dur > 0 ? offset % dur : 0;
  audioSource.start(0, start);
  trackClock = { t: audioContext.currentTime, pos: start, rate: audioSource.playbackRate.value };
  startAudioLeveler();
  startTrackDrums();
}

// ── Track clock ────────────────────────────────
// Where the uploaded track is at a given audioContext time. The position
// is counted without wrapping at the end of the song (the track loops),
// so the drums can be scheduled across the loop point.
let trackClock = null;    // { t: context time, pos: track seconds, rate }
function trackPosAt(time) {
  if (!trackClock) return 0;
  return trackClock.pos + (time - trackClock.t) * trackClock.rate;
}
// Changes the track's speed and moves the clock's reference point.
function setTrackRate(rate) {
  if (!audioSource) return;
  if (audioContext && trackClock) {
    const now = audioContext.currentTime;
    trackClock = { t: now, pos: trackPosAt(now), rate };
  }
  audioSource.playbackRate.value = rate;
}

// ═══════════════════════════════════════════════
// MUSIC STYLE ON THE UPLOADED TRACK
// ═══════════════════════════════════════════════
// The Playback panel's "Style on track" setting (shown while a track is
// loaded) puts the selected music style on the user's own song:
//   off    — the song as it is
//   fx     — the style's sound: its tone (filters and a little warmth),
//            reverb and chorus
//   drums  — the same, plus the style's drum pattern, played in time with
//            the song (its beats are found by analyseBeatGrid)
// Built with the Web Audio API in the track's own audio context, after the
// error effects, so a flagged line still sounds muffled.
const TRACK_THEME_KEY   = 'cb-track-theme';
const TRACK_THEME_MODES = { off: 'Off', fx: 'Effects only', drums: 'Effects + drums' };
const TRACK_TONE = {
  lofi:       { highpass: 70, lowpass: 3800,  warmth: 0.35, reverbDecay: 1.8 },
  jazz:       { highpass: 60, lowpass: 7500,  warmth: 0.15, reverbDecay: 2.2 },
  rock:       { highpass: 45, lowpass: 12000, warmth: 0.6,  reverbDecay: 1.4 },
  electronic: { highpass: 35, lowpass: 16000, warmth: 0.2,  reverbDecay: 1.8 },
  ambient:    { highpass: 90, lowpass: 5500,  warmth: 0,    reverbDecay: 4.0 },
};

function trackThemeMode() {
  let v = null;
  try { v = localStorage.getItem(TRACK_THEME_KEY); } catch (e) {}
  return TRACK_THEME_MODES[v] ? v : 'fx';
}
function styleKey() {
  return STYLE_PRESETS[styleSelect?.value] ? styleSelect.value : 'lofi';
}

// Reverb: a burst of noise that dies away over `decay` seconds.
const impulseCache = new Map();
function reverbImpulse(decay) {
  const key = `${audioContext.sampleRate}:${decay}`;
  if (impulseCache.has(key)) return impulseCache.get(key);
  const sr = audioContext.sampleRate, len = Math.floor(sr * decay);
  const buf = audioContext.createBuffer(2, len, sr);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
  }
  impulseCache.set(key, buf);
  return buf;
}

// Gentle tape-like saturation ("warmth"); 0 leaves the sound unchanged.
function warmthCurve(amount) {
  const n = 1024, curve = new Float32Array(n), k = 1 + amount * 4;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = amount ? Math.tanh(k * x) / Math.tanh(k) : x;
  }
  return curve;
}

let themeNodes = null;
// Input of the style chain (built once per audio context).
function trackThemeInput() {
  if (themeNodes && themeNodes.ctx === audioContext) return themeNodes.input;
  const ctx = audioContext;
  const n = { ctx };
  n.input  = ctx.createGain();
  n.output = ctx.createGain();
  n.hp  = ctx.createBiquadFilter(); n.hp.type = 'highpass'; n.hp.Q.value = 0.7;
  n.lp  = ctx.createBiquadFilter(); n.lp.type = 'lowpass';  n.lp.Q.value = 0.7;
  n.sat = ctx.createWaveShaper();   n.sat.oversample = '2x';
  n.dry = ctx.createGain();
  n.verb = ctx.createConvolver();
  n.verbGain = ctx.createGain();
  n.chorus = ctx.createDelay(0.05);  n.chorus.delayTime.value = 0.0035;
  n.chorusGain = ctx.createGain();
  n.lfo = ctx.createOscillator();    n.lfo.frequency.value = 1.5;
  n.lfoDepth = ctx.createGain();     n.lfoDepth.gain.value = 0.002;
  n.lfo.connect(n.lfoDepth).connect(n.chorus.delayTime);
  n.lfo.start();
  n.hp.connect(n.lp).connect(n.sat);
  n.sat.connect(n.dry).connect(n.output);
  n.sat.connect(n.verb).connect(n.verbGain).connect(n.output);
  n.sat.connect(n.chorus).connect(n.chorusGain).connect(n.output);
  n.output.connect(trackOutput());
  themeNodes = n;
  applyTrackTheme();
  return n.input;
}

// Routes the track through the style chain, or straight past it (Off),
// and sets the chain to the current style. Safe to call while playing.
function applyTrackTheme() {
  const n = themeNodes;
  if (!n) return;
  try { n.input.disconnect(); } catch (e) {}
  if (trackThemeMode() === 'off') { n.input.connect(n.output); return; }
  const style = getStyle();
  const tone  = TRACK_TONE[styleKey()] || TRACK_TONE.lofi;
  const now   = n.ctx.currentTime;
  n.hp.frequency.setTargetAtTime(tone.highpass, now, 0.05);
  n.lp.frequency.setTargetAtTime(tone.lowpass, now, 0.05);
  n.sat.curve = warmthCurve(tone.warmth);
  n.verb.buffer = reverbImpulse(tone.reverbDecay);
  n.verbGain.gain.setTargetAtTime(0.5 * (style.reverbWet ?? 0.3), now, 0.05);
  n.chorusGain.gain.setTargetAtTime(0.5 * (style.chorusWet ?? 0.2), now, 0.05);
  n.dry.gain.setTargetAtTime(1 - 0.3 * (style.reverbWet ?? 0.3), now, 0.05);
  n.input.connect(n.hp);
}

// ── Beat grid of the uploaded track ────────────
// Finds the song's exact tempo and where its bars start, so the style's
// drums can play in time with it. Starts from detectTempo's estimate,
// then tries tempos within ±1.5 BPM and every start offset, and keeps the
// one whose beats land on the most note onsets over the whole song. The
// first beat of the bar is the one of each 4 with the strongest onsets.
// Returns { bpm, start } (start: seconds to the first downbeat), or null.
const beatGridCache = new WeakMap();
function analyseBeatGrid(buffer, bpmGuess) {
  if (!buffer || !bpmGuess) return null;
  if (beatGridCache.has(buffer)) return beatGridCache.get(buffer);
  const sr = buffer.sampleRate, chans = buffer.numberOfChannels;
  const hop = 512, fps = sr / hop, frames = Math.floor(buffer.length / hop);
  if (frames < fps * 6) return null;
  const data = Array.from({ length: chans }, (_, c) => buffer.getChannelData(c));
  const onset = new Float32Array(frames);
  let prev = 0;
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let i = f * hop, end = i + hop; i < end; i += 2) {
      let v = 0;
      for (let c = 0; c < chans; c++) v += data[c][i];
      s += v * v;
    }
    const e = Math.log1p(100 * Math.sqrt(s / (hop / 2)));
    onset[f] = Math.max(0, e - prev);
    prev = e;
  }
  const at = (t) => {                      // strongest onset near frame t
    const i = Math.round(t);
    return Math.max(onset[i - 1] || 0, onset[i] || 0, onset[i + 1] || 0);
  };
  let best = { score: -1 };
  for (let bpm = bpmGuess - 1.5; bpm <= bpmGuess + 1.5; bpm += 0.01) {
    const period = fps * 60 / bpm;
    for (let ph = 0; ph < period; ph += 1) {
      let s = 0;
      for (let t = ph; t < frames; t += period) s += at(t);
      if (s > best.score) best = { score: s, bpm, ph, period };
    }
  }
  if (best.score <= 0) return null;
  const bar = [0, 0, 0, 0];
  for (let k = 0, t = best.ph; t < frames; k++, t += best.period) bar[k % 4] += at(t);
  const down = bar.indexOf(Math.max(...bar));
  // +0.5: an onset is found in the frame it starts in, so on average half
  // a frame after the frame's start.
  const grid = { bpm: best.bpm, start: (best.ph + 0.5 + down * best.period) / fps };
  beatGridCache.set(buffer, grid);
  return grid;
}

// ── Style drums on the uploaded track ──────────
// Drawn with the Web Audio API (a pitch-swept kick, noise snare and hats),
// shaped by the style's drum kit, and scheduled a little ahead of time
// from the track clock so they stay on the song's beat.
let drumTimer = null, drumBus = null, noiseBuf = null;
let drumState = null;       // { loop, step } next 16th step to schedule

function noiseBuffer() {
  if (noiseBuf && noiseBuf.sampleRate === audioContext.sampleRate) return noiseBuf;
  const len = audioContext.sampleRate;
  noiseBuf = audioContext.createBuffer(1, len, audioContext.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return noiseBuf;
}

function drumHit(kind, time, kit, vel) {
  const ctx = audioContext;
  const amp = ctx.createGain();
  amp.connect(drumBus);
  if (kind === 'kick') {
    const osc = ctx.createOscillator();
    const base = 48;
    osc.frequency.setValueAtTime(base * Math.pow(2, (kit.kickOctaves ?? 8) / 2), time);
    osc.frequency.exponentialRampToValueAtTime(base, time + (kit.kickPitchDecay ?? 0.06));
    amp.gain.setValueAtTime(vel, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.35);
    osc.connect(amp);
    osc.start(time); osc.stop(time + 0.4);
    return;
  }
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer();
  const filter = ctx.createBiquadFilter();
  let decay;
  if (kind === 'snare') {
    filter.type = (kit.snareNoiseType === 'pink') ? 'bandpass' : 'highpass';
    filter.frequency.value = (kit.snareNoiseType === 'pink') ? 1800 : 1200;
    decay = 0.18;
  } else {
    filter.type = 'highpass';
    filter.frequency.value = 6000 + (kit.hihatFrequency ?? 400) * 4;
    decay = kind === 'openHat' ? 0.3 : (kit.hihatDecay ?? 0.04) + 0.02;
  }
  amp.gain.setValueAtTime(vel, time);
  amp.gain.exponentialRampToValueAtTime(0.001, time + decay);
  src.connect(filter).connect(amp);
  src.start(time, Math.random() * 0.5); src.stop(time + decay + 0.05);
}

const DRUM_VEL = { kick: 0.9, snare: 0.45, hihat: 0.18, openHat: 0.14 };

function startTrackDrums() {
  stopTrackDrums();
  if (trackThemeMode() !== 'drums' || !audioSource || !audioBuffer || !trackClock) return;
  const grid = analyseBeatGrid(audioBuffer, trackBpm);
  if (!grid) {
    setMusicStatus('Could not find a steady beat in this song, so only the style\'s effects are added.', '');
    return;
  }
  const dur   = audioBuffer.duration;
  const stepT = 60 / grid.bpm / 4;
  // Drums sit under the song: louder songs get louder drums.
  drumBus = audioContext.createGain();
  drumBus.gain.value = Math.min(0.7, Math.max(0.2, trackLoudness(audioBuffer) * 3));
  drumBus.connect(trackThemeInput());
  const pos  = trackPosAt(audioContext.currentTime);
  const loop = Math.floor(pos / dur);
  drumState = { loop, step: Math.ceil((pos - loop * dur - grid.start) / stepT) };
  const firstStep = () => Math.ceil(-grid.start / stepT);
  drumTimer = setInterval(() => {
    if (!audioSource || !trackClock) return;
    const horizon = audioContext.currentTime + 0.15;
    const style = getStyle(), pattern = style.loopPattern || {}, kit = style.drumKit || {};
    for (let guard = 0; guard < 64; guard++) {
      const local = grid.start + drumState.step * stepT;
      if (local >= dur) { drumState = { loop: drumState.loop + 1, step: firstStep() }; continue; }
      const time = trackClock.t + (drumState.loop * dur + local - trackClock.pos) / trackClock.rate;
      if (time > horizon) break;
      if (time >= audioContext.currentTime - 0.01) {
        const s = ((drumState.step % 16) + 16) % 16;
        for (const kind of ['kick', 'snare', 'hihat', 'openHat']) {
          if (pattern[kind]?.[s]) drumHit(kind, Math.max(time, audioContext.currentTime), kit, DRUM_VEL[kind]);
        }
      }
      drumState.step++;
    }
  }, 25);
}

function stopTrackDrums() {
  clearInterval(drumTimer);
  drumTimer = null;
  drumState = null;
  if (drumBus) { try { drumBus.disconnect(); } catch (e) {} drumBus = null; }
}

// Average loudness (RMS) of a track, used to set the drums' level.
const loudnessCache = new WeakMap();
function trackLoudness(buffer) {
  if (loudnessCache.has(buffer)) return loudnessCache.get(buffer);
  const d = buffer.getChannelData(0);
  let s = 0, n = 0;
  for (let i = 0; i < d.length; i += 64) { s += d[i] * d[i]; n++; }
  const rms = n ? Math.sqrt(s / n) : 0.1;
  loudnessCache.set(buffer, rms);
  return rms;
}

// "Style on track" select in the Playback panel.
const trackThemeRow    = document.getElementById('track-theme-row');
const trackThemeSelect = document.getElementById('track-theme-select');
if (trackThemeSelect) {
  trackThemeSelect.value = trackThemeMode();
  trackThemeSelect.addEventListener('change', () => {
    try { localStorage.setItem(TRACK_THEME_KEY, trackThemeSelect.value); } catch (e) {}
    applyTrackTheme();
    if (isPlaying && playMode === 'track') {
      if (trackThemeMode() === 'drums') { audioFxRate = 1; setTrackRate(trackSpeed()); startTrackDrums(); }
      else stopTrackDrums();
    }
    updateNowPlaying();
    if (window.toast) {
      const mode = trackThemeMode();
      toast(mode === 'off' ? 'Your track plays as it is.'
                           : `${getStyle().name} ${mode === 'drums' ? 'effects and drums' : 'effects'} on your track.`,
            'info', { key: 'track-theme' });
    }
  });
}

// Last step before the speakers for the uploaded track. Its volume is 0
// while "Music and error sounds" is turned off (features.js).
let audioOut = null;
function trackOutput() {
  if (!audioOut) {
    audioOut = audioContext.createGain();
    audioOut.connect(audioContext.destination);
  }
  audioOut.gain.value = soundOn() ? 1 : 0;
  return audioOut;
}

// ── Feature toggle: music and error sounds ─────
// When it is off, playback still steps through the lines (highlights,
// waveform, issue cards) but nothing is heard.
function soundOn() {
  return !window.BBFeatures || BBFeatures.get('sound');
}
function applySoundSetting() {
  const on = soundOn();
  try { Tone.getDestination().mute = !on; } catch (e) {}
  if (audioOut && audioContext) audioOut.gain.setTargetAtTime(on ? 1 : 0, audioContext.currentTime, 0.02);
}

function stopAudioFile() {
  stopTrackDrums();
  try { audioSource?.stop(); audioSource?.disconnect(); } catch(e) {}
  audioSource = null;
  trackClock = null;
  stopAudioLeveler();
}

function applyAudioFx(severity) {
  if (!audioSource || !audioDistNode) return;
  const fx    = SEVERITY_FX[severity];
  const level = errorSoundLevel();
  const curve = makeDistortionCurve(fx.distortion * level.amount * 400);
  audioDistNode.curve = curve;
  audioMuffle?.frequency.setTargetAtTime(muffleCutoff(severity, level.amount), audioContext.currentTime, 0.05);
  // With the style's drums on the track, the speed stays steady so the
  // drums keep in time; the other effects still apply.
  audioFxRate = trackThemeMode() === 'drums' ? 1 : 1 - (1 - fx.rateMult) * Math.min(1, level.amount);
  setTrackRate(audioFxRate * trackSpeed());
  // The volume is evened out by startAudioLeveler.
}

function resetAudioFx() {
  if (!audioSource || !audioDistNode) return;
  audioDistNode.curve = makeDistortionCurve(0);
  audioMuffle?.frequency.setTargetAtTime(OPEN_CUTOFF, audioContext.currentTime, 0.08);
  audioFxRate = 1;
  setTrackRate(trackSpeed());
}

// Builds the distortion applied to uploaded tracks on lines with errors.
function makeDistortionCurve(amount) {
  const n = 256, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = amount === 0 ? x : ((Math.PI + amount) * x) / (Math.PI + amount * Math.abs(x));
  }
  return curve;
}

// ═══════════════════════════════════════════════
// MUSIC STYLE (☰ menu → Sound → Music style)
// ═══════════════════════════════════════════════
// Ready-made styles for the generated music, played when no track is
// uploaded. Each one only lists what differs from the Lo-fi default.
const STYLE_PRESETS = {
  lofi: { ...DEFAULT_STYLE, name: 'Lo-fi Chill' },

  jazz: {
    ...DEFAULT_STYLE,
    name: 'Smooth Jazz',
    description: 'Mellow ii–V–I changes with a soft ride cymbal',
    bpm: 100,
    oscillatorType: 'sine',
    chordProgression: [['D3','F3','A3','C4'],['G2','B2','D3','F3'],['C3','E3','G3','B3'],['A2','C3','E3','G3']],
    bassLine:  ['D2','F2','G2','B1','C2','E2','A1','C2'],
    padChords: [['F4','A4','C5'],['B3','D4','F4'],['E4','G4','B4'],['C4','E4','G4']],
    leadNotes: ['A4','C5','D5','E5','G5','A5','B5','D6'],
    chordMap:  { clean: ['C4','E4'], warning: ['F4','B4'], error: ['Eb3','A3'], critical: ['C3','F#3'] },
    envelope:  { attack: 0.02, decay: 0.4, sustain: 0.3, release: 1.0 },
    reverbWet: 0.35,
    chorusWet: 0.15,
    volume:    -13,
    loopPattern: {
      kick:    [1,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0],
      snare:   [0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,1],
      hihat:   [1,0,0,1,1,0,0,1,1,0,0,1,1,0,0,1],
      openHat: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]
    },
    drumKit: { kickPitchDecay: 0.05, kickOctaves: 6, snareNoiseType: 'pink', hihatFrequency: 300, hihatDecay: 0.08 }
  },

  rock: {
    ...DEFAULT_STYLE,
    name: 'Rock Drive',
    description: 'Driving power chords and a straight backbeat',
    bpm: 125,
    oscillatorType: 'sawtooth',
    chordProgression: [['E3','B3','E4'],['C3','G3','C4'],['G2','D3','G3'],['D3','A3','D4']],
    bassLine:  ['E2','E2','C2','C2','G1','G1','D2','D2'],
    padChords: [['E4','G4','B4'],['C4','E4','G4'],['G3','B3','D4'],['D4','F#4','A4']],
    leadNotes: ['E4','G4','A4','B4','D5','E5','G5','B5'],
    chordMap:  { clean: ['E4','B4'], warning: ['F4','C5'], error: ['Bb3','E4'], critical: ['E3','Bb3'] },
    envelope:  { attack: 0.01, decay: 0.2, sustain: 0.6, release: 0.4 },
    reverbWet: 0.2,
    chorusWet: 0.1,
    volume:    -17,
    loopPattern: {
      kick:    [1,0,0,0,0,0,1,0,1,0,0,0,0,0,0,0],
      snare:   [0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,0],
      hihat:   [1,0,1,0,1,0,1,0,1,0,1,0,1,0,1,0],
      openHat: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0]
    },
    drumKit: { kickPitchDecay: 0.05, kickOctaves: 6, snareNoiseType: 'white', hihatFrequency: 500, hihatDecay: 0.03 }
  },

  electronic: {
    ...DEFAULT_STYLE,
    name: 'Electronic Pulse',
    description: 'Four-on-the-floor beat with an offbeat bass',
    bpm: 124,
    oscillatorType: 'square',
    chordProgression: [['A2','C3','E3'],['F2','A2','C3'],['C3','E3','G3'],['G2','B2','D3']],
    bassLine:  ['A1','A2','F1','F2','C2','C3','G1','G2'],
    padChords: [['A3','C4','E4'],['F3','A3','C4'],['C4','E4','G4'],['G3','B3','D4']],
    leadNotes: ['A4','C5','E5','G5','A5','C6','E6','G5'],
    chordMap:  { clean: ['A4','E5'], warning: ['G#4','D5'], error: ['D#4','A4'], critical: ['A3','D#4'] },
    envelope:  { attack: 0.005, decay: 0.15, sustain: 0.4, release: 0.3 },
    reverbWet: 0.3,
    chorusWet: 0.3,
    volume:    -18,
    loopPattern: {
      kick:    [1,0,0,0,1,0,0,0,1,0,0,0,1,0,0,0],
      snare:   [0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,0],
      hihat:   [0,0,1,0,0,0,1,0,0,0,1,0,0,0,1,0],
      openHat: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0]
    },
    drumKit: { kickPitchDecay: 0.03, kickOctaves: 10, snareNoiseType: 'white', hihatFrequency: 600, hihatDecay: 0.02 }
  },

  ambient: {
    ...DEFAULT_STYLE,
    name: 'Ambient Calm',
    description: 'Slow, airy chords with very light percussion',
    bpm: 70,
    oscillatorType: 'sine',
    chordProgression: [['C3','E3','G3','B3'],['A2','C3','E3','G3'],['F2','A2','C3','E3'],['G2','B2','D3','E3']],
    bassLine:  ['C2','C2','A1','A1','F1','F1','G1','G1'],
    padChords: [['E4','G4','B4'],['C4','E4','G4'],['A3','C4','E4'],['B3','D4','G4']],
    leadNotes: ['E5','G5','B5','C6','D6','E6','G6','B5'],
    chordMap:  { clean: ['C5','G5'], warning: ['B4','F5'], error: ['F4','B4'], critical: ['C4','F#4'] },
    envelope:  { attack: 0.4, decay: 0.5, sustain: 0.7, release: 2.0 },
    reverbWet: 0.7,
    chorusWet: 0.4,
    volume:    -16,
    loopPattern: {
      kick:    [1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],
      snare:   [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],
      hihat:   [0,0,1,0,0,0,1,0,0,0,1,0,0,0,1,0],
      openHat: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]
    },
    drumKit: { kickPitchDecay: 0.08, kickOctaves: 5, snareNoiseType: 'pink', hihatFrequency: 250, hihatDecay: 0.05 }
  }
};
const STYLE_KEY = 'cb-music-style';

// Switches the generated music to a preset. Rebuilds the instruments
// (and restarts playback if it was playing) so the change is heard
// straight away.
function applyMusicStyle(key, { announce = true, remember = false } = {}) {
  const preset = STYLE_PRESETS[key] || STYLE_PRESETS.lofi;
  currentStyle = preset;
  magentaGroove = null;
  // With an uploaded track, the slider stays on the track's speed.
  if (!audioBuffer) {
    bpmRange.value = preset.bpm;
    bpmVal.textContent = preset.bpm;
    updateBpmFill();
  }

  // With an uploaded track the style only changes the track's effects
  // (and drums), so it switches without restarting.
  const restart = isPlaying && playMode !== 'track';
  if (restart) stopPlayback();
  else if (isPaused) stopLoop();
  if (synthsReady) teardownSynths();
  if (restart) startPlayback();
  applyTrackTheme();

  try { localStorage.setItem(STYLE_KEY, key); } catch (e) {}
  updateNowPlaying();
  if (remember) saveMusicPreference();
  if (lastRisk) refreshGroove();
  if (announce) {
    setMusicStatus(
      audioBuffer
        ? (trackThemeMode() === 'off'
            ? `🎵 ${preset.name} selected — set "Style on track" to hear it on your song`
            : `🎵 ${preset.name} ${trackThemeMode() === 'drums' ? 'effects and drums' : 'effects'} on your track`)
        : `🎵 ${preset.name} — ${preset.description}`,
      'ok'
    );
  }
}

if (styleSelect) {
  let saved = 'lofi';
  try { saved = localStorage.getItem(STYLE_KEY) || 'lofi'; } catch (e) {}
  if (!STYLE_PRESETS[saved]) saved = 'lofi';
  styleSelect.value = saved;
  applyMusicStyle(saved, { announce: false });
  styleSelect.addEventListener('change', () => {
    applyMusicStyle(styleSelect.value, { remember: true });
    if (window.toast) toast(`Music style: ${getStyle().name}`, 'info', { key: 'style' });
  });
}

// ── "Now playing" line in the Playback panel ───
// Always shows what Play will use: the user's track, or the generated
// music style.
function updateNowPlaying() {
  const nameEl = document.getElementById('now-playing-name');
  const kindEl = document.getElementById('now-playing-kind');
  if (!nameEl || !kindEl) return;
  if (audioBuffer && currentTrackName) {
    nameEl.textContent = `🎵 ${currentTrackName}`;
    nameEl.title = currentTrackName;
    const mode = trackThemeMode();
    kindEl.textContent = mode === 'off' ? 'Your track'
      : `Your track · ${getStyle().name}${mode === 'drums' ? ' + drums' : ''}`;
  } else {
    const opt = styleSelect?.selectedOptions?.[0];
    const label = opt ? opt.textContent.trim() : (getStyle().name || 'Generated music');
    nameEl.textContent = label;
    nameEl.title = label;
    kindEl.textContent = magentaGroove ? 'Generated · Magenta groove' : 'Generated';
  }
  if (trackThemeRow) trackThemeRow.hidden = !audioBuffer;
  // The stopped position depends on the source (song time or bars).
  if (!isPlaying && !isPaused && currentLine) currentLine.textContent = idlePositionLabel();
}

// ── Notice pop-up ──────────────────────────────
// A simple message box (title, text, OK, and an optional extra button).
// Built once on first use; shared with tracks.js.
function showNotice({ title, message, actionLabel, onAction, cancelLabel }) {
  let modal = document.getElementById('notice-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'notice-modal';
    modal.className = 'cb-bugreport-modal';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'notice-title');
    modal.innerHTML = `
      <div class="cb-bugreport-modal__box cb-notice">
        <div class="cb-bugreport-modal__header">
          <span id="notice-title" class="cb-bugreport-modal__title"></span>
          <button type="button" class="cb-btn cb-btn--ghost" data-notice-close title="Close" aria-label="Close">✕</button>
        </div>
        <p id="notice-msg" class="cb-bugreport-modal__hint cb-notice__msg"></p>
        <div class="cb-bugreport-modal__actions">
          <button type="button" id="notice-action" class="cb-btn cb-btn--primary" hidden></button>
          <button type="button" id="notice-ok" class="cb-btn cb-btn--ghost" data-notice-close>OK</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    const close = () => { modal.hidden = true; };
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-notice-close]')) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.hidden) close();
    });
  }
  modal.querySelector('#notice-title').textContent = title || '';
  modal.querySelector('#notice-msg').textContent = message || '';
  const action = modal.querySelector('#notice-action');
  if (actionLabel && onAction) {
    action.textContent = actionLabel;
    action.hidden = false;
    action.onclick = () => {
      modal.hidden = true;
      // After this click has finished (it would otherwise also count as
      // a click outside the ☰ menu and close it again).
      setTimeout(onAction, 0);
    };
  } else {
    action.hidden = true;
    action.onclick = null;
  }
  modal.querySelector('#notice-ok').textContent = cancelLabel || 'OK';
  modal.hidden = false;
  modal.querySelector('#notice-ok').focus();
}

function setMusicStatus(msg, state) {
  if (!musicStatus) return;
  musicStatus.textContent = msg;
  musicStatus.className   = 'cb-music-status' + (state ? ' cb-music-status--' + state : '');
}

// ── Screen-reader announcements ────────────────
// A hidden live region: whatever is put here is read out by screen
// readers, for results that would otherwise only be seen on screen.
const srAnnouncer = document.createElement('div');
srAnnouncer.className = 'cb-sr-only';
srAnnouncer.setAttribute('role', 'status');
srAnnouncer.setAttribute('aria-live', 'polite');
document.body.appendChild(srAnnouncer);

function announce(msg) {
  srAnnouncer.textContent = '';
  // Set on the next tick so the same message is read again if repeated.
  setTimeout(() => { srAnnouncer.textContent = msg; }, 50);
}
window.announce = announce;

// What the BugBeat screen reader (sr.js) needs from the editor page:
// the code, the cursor line and the latest results.
window.BBApp = {
  hasResults: () => beatData.length > 0,
  summary: () => analysisSummary(beatData, lastRisk || 'low'),
  issues: () => beatData.filter(b => b.severity !== 'clean'),
  currentLine: () => (monacoEditor && monacoEditor.getPosition()?.lineNumber) || 1,
  lineCount: () => (monacoEditor ? monacoEditor.getModel().getLineCount() : 0),
  lineText: (n) => (monacoEditor ? monacoEditor.getModel().getLineContent(n) : ''),
  focusEditor: () => { if (monacoEditor) monacoEditor.focus(); },
  // Puts the cursor on a line and marks it like clicking its issue card.
  goToLine(n) {
    if (!monacoEditor) return;
    monacoEditor.setPosition({ lineNumber: n, column: 1 });
    monacoEditor.revealLineInCenter(n);
    document.querySelectorAll('.cb-beat').forEach((beat, i) => {
      beat.classList.toggle('cb-beat--active', beatData[i]?.line === n);
    });
    document.querySelectorAll('.cb-issue').forEach(card => {
      card.classList.toggle('cb-issue--current', Number(card.dataset.line) === n);
    });
  },
};

function analysisSummary(lines, risk) {
  const count = sev => lines.filter(l => l.severity === sev).length;
  const parts = [['critical', 'critical'], ['error', 'error'], ['warning', 'warning']]
    .map(([sev, word]) => [count(sev), word])
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`);
  const total = lines.filter(l => l.severity !== 'clean').length;
  if (!total) return `Analysis complete. No issues found in ${lines.length} lines.`;
  return `Analysis complete. ${total} issue${total === 1 ? '' : 's'} found: ${parts.join(', ')}. ` +
         `Risk level ${risk}. The issues are listed in the Detected Issues panel.`;
}

// ═══════════════════════════════════════════════
// TONE.JS — FULL MULTI-LAYER ENGINE
// ═══════════════════════════════════════════════
function getStyle() { return currentStyle || DEFAULT_STYLE; }

function initSynths() {
  if (synthsReady) return;
  const style = getStyle();
  const oscType = style.oscillatorType || 'triangle';
  const drum = style.drumKit || {};

  limiter    = new Tone.Limiter(-2).toDestination();
  reverb     = new Tone.Reverb({ decay: 2.0, wet: style.reverbWet }).connect(limiter);
  chorus     = new Tone.Chorus({ frequency: 1.5, delayTime: 3.5, depth: 0.7, wet: style.chorusWet }).connect(reverb);
  fxGain     = new Tone.Gain(1).connect(chorus);
  muffle     = new Tone.Filter({ type: 'lowpass', frequency: OPEN_CUTOFF, rolloff: -24, Q: 0.7 }).connect(fxGain);
  distortion = new Tone.Distortion({ distortion: 0, wet: 0 }).connect(muffle);
  pitchShift = new Tone.PitchShift({ pitch: 0, windowSize: 0.1 }).connect(distortion);

  bassSynth = new Tone.Synth({
    oscillator: { type: oscType },
    envelope: { attack: 0.01, decay: 0.3, sustain: 0.6, release: 0.5 },
    volume: -10
  }).connect(pitchShift);

  padSynth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: oscType },
    envelope: { attack: 0.3, decay: 0.5, sustain: 0.7, release: 1.5 },
    volume: -22
  }).connect(reverb);

  melodySynth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: oscType },
    envelope: style.envelope,
    volume: style.volume ?? -14
  }).connect(pitchShift);

  leadSynth = new Tone.Synth({
    oscillator: { type: oscType },
    envelope: { attack: 0.005, decay: 0.2, sustain: 0.3, release: 0.4 },
    volume: -11
  }).connect(pitchShift);

  const hihatFreq = drum.hihatFrequency ?? 400;

  kickSynth = new Tone.MembraneSynth({
    pitchDecay: drum.kickPitchDecay ?? 0.06, octaves: drum.kickOctaves ?? 8,
    envelope: { attack: 0.001, decay: 0.35, sustain: 0, release: 0.1 },
    volume: -12
  }).connect(limiter);

  snareSynth = new Tone.NoiseSynth({
    noise: { type: drum.snareNoiseType ?? 'white' },
    envelope: { attack: 0.001, decay: 0.18, sustain: 0.02, release: 0.05 },
    volume: -17
  }).connect(reverb);

  hihatSynth = new Tone.MetalSynth({
    frequency: hihatFreq, envelope: { attack: 0.001, decay: drum.hihatDecay ?? 0.04, release: 0.01 },
    harmonicity: 5.1, modulationIndex: 32, resonance: 4000, octaves: 1.5,
    volume: -22
  }).connect(limiter);

  openHihatSynth = new Tone.MetalSynth({
    frequency: hihatFreq * 1.5, envelope: { attack: 0.001, decay: 0.3, release: 0.1 },
    harmonicity: 5.1, modulationIndex: 16, resonance: 3000, octaves: 1.5,
    volume: -23
  }).connect(reverb);

  synthsReady = true;
}

function teardownSynths() {
  stopLoop();
  [bassSynth, padSynth, melodySynth, leadSynth,
   kickSynth, snareSynth, hihatSynth, openHihatSynth,
   reverb, chorus, distortion, pitchShift, muffle, fxGain, limiter
  ].forEach(n => { try { n?.dispose(); } catch(e) {} });
  synthsReady = false;
}

function startLoop() {
  stopLoop();
  const style   = getStyle();
  const pattern = style.loopPattern;
  const prog    = style.chordProgression;
  const pads    = style.padChords  || [['C4','E4','G4']];
  const bass    = style.bassLine   || ['C2'];
  const lead    = style.leadNotes  || ['C5'];

  Tone.getTransport().bpm.value = parseInt(bpmRange.value);

  const bassSeq = new Tone.Sequence((time, i) => {
    try { bassSynth.triggerAttackRelease(bass[i % bass.length], '8n', time); } catch(e) {}
  }, [...Array(8).keys()], '8n');

  const padSeq = new Tone.Sequence((time, i) => {
    try { padSynth.triggerAttackRelease(pads[i % pads.length], '2n', time); } catch(e) {}
  }, [...Array(4).keys()], '2n');

  const melodySeq = new Tone.Sequence((time, i) => {
    try { melodySynth.triggerAttackRelease(prog[i % prog.length], '4n', time); } catch(e) {}
    chordIndex++;
  }, [...Array(4).keys()], '1n');

  // With a Magenta groove, the lead plays the style's 8 notes and then
  // Magenta's 8-note continuation, and the drums alternate the style's
  // bar with Magenta's answering bar. magentaGroove is read on every step,
  // so a groove that arrives mid-playback joins in at the next note.
  let leadStep = 0;
  const leadSeq = new Tone.Sequence((time) => {
    const notes = magentaGroove ? lead.concat(magentaGroove.lead) : lead;
    try { leadSynth.triggerAttackRelease(notes[leadStep % notes.length], '8n', time); } catch(e) {}
    leadStep++;
  }, [...Array(8).keys()], '4n');

  const drumSeq = new Tone.Sequence((time, i) => {
    const s = i % 16;
    const bar = (i >= 16 && magentaGroove) ? magentaGroove.drums : pattern;
    if (bar.kick?.[s])    { try { kickSynth.triggerAttackRelease('C1','8n',time); } catch(e) {} }
    if (bar.snare?.[s])   { try { snareSynth.triggerAttackRelease('16n',time); } catch(e) {} }
    if (bar.hihat?.[s])   { try { hihatSynth.triggerAttackRelease('32n',time); } catch(e) {} }
    if (bar.openHat?.[s]) { try { openHihatSynth.triggerAttackRelease('8n',time); } catch(e) {} }
  }, [...Array(32).keys()], '16n');

  bassSeq.start(0); padSeq.start(0); melodySeq.start(0);
  leadSeq.start('2m'); drumSeq.start(0);
  Tone.getTransport().start();
  toneLoop = { bassSeq, padSeq, melodySeq, leadSeq, drumSeq };
}

function stopLoop() {
  if (toneLoop) {
    Object.values(toneLoop).forEach(seq => { try { seq?.stop(); seq?.dispose(); } catch(e) {} });
  }
  try { Tone.getTransport().stop(); Tone.getTransport().cancel(); } catch(e) {}
  toneLoop = null; chordIndex = 0;
}

// Changes how a beat sounds (distortion and pitch) based on its line's severity.
function applyFx(severity) {
  const fx    = SEVERITY_FX[severity] || SEVERITY_FX.clean;
  const level = errorSoundLevel();
  try {
    distortion.distortion = Math.min(1, fx.distortion * level.amount);
    distortion.wet.value  = Math.min(1, fx.distWet * level.amount);
    pitchShift.pitch      = fx.pitchShift * Math.min(1, level.amount);
    muffle.frequency.rampTo(muffleCutoff(severity, level.amount), 0.06);
    // Keep the distorted line about as loud as a clean one.
    fxGain.gain.rampTo(FX_LEVEL[severity] ?? 1, 0.04);
  } catch(e) {}
  applyAudioFx(severity);
}

function resetFx() {
  try {
    distortion.distortion = 0;
    distortion.wet.value  = 0;
    pitchShift.pitch      = 0;
    muffle.frequency.rampTo(OPEN_CUTOFF, 0.1);
    fxGain.gain.rampTo(1, 0.04);
  } catch(e) {}
  resetAudioFx();
}

// Adds a soft chord to a beat whose line has an error or critical issue
// (the earcon marks every flagged line). No extra drum hits: the panel
// asked for a milder error sound.
function accentBeat(severity) {
  if (!synthsReady || (severity !== 'error' && severity !== 'critical')) return;
  const notes = getStyle().chordMap?.[severity] || ['C4'];
  const now   = Tone.now() + 0.01;
  const v     = errorSoundLevel().accent * 0.5;
  try {
    melodySynth.triggerAttackRelease(notes, severity === 'critical' ? '4n' : '8n', now, v);
  } catch(e) {}
}

// ── Earcon ─────────────────────────────────────
// A short, soft sound that marks a flagged line, so the severity can be
// told by ear alone (also with an uploaded track): 1 falling tone for a
// warning, 2 for an error, 3 for a critical issue. The tones are the fifth,
// the root and the lower fifth of the current style's key, so they fit the
// music in major and minor styles. Not muffled or distorted.
const EARCON_TONES = { warning: 1, error: 2, critical: 3 };
let earconSynth = null;
function playEarcon(severity) {
  const count = EARCON_TONES[severity];
  if (!count || typeof Tone === 'undefined') return;
  try {
    if (!earconSynth) {
      earconSynth = new Tone.PolySynth(Tone.Synth, {
        oscillator: { type: 'sine' },
        envelope: { attack: 0.008, decay: 0.28, sustain: 0, release: 0.35 },
        volume: -15
      }).toDestination();
    }
    const root = Tone.Frequency(getStyle().chordMap?.clean?.[0] || 'C4').toMidi() % 12 + 72;   // octave 5
    const notes = [root + 7, root, root - 5].map(m => Tone.Frequency(m, 'midi').toNote());
    const v = 0.35 + 0.45 * errorSoundLevel().accent;
    const now = Tone.now() + 0.02;
    for (let i = 0; i < count; i++) {
      earconSynth.triggerAttackRelease(notes[i], 0.16, now + i * 0.14, v * (1 - i * 0.08));
    }
  } catch (e) {}
}

// ═══════════════════════════════════════════════
// SEQUENCER PLAYBACK
// ═══════════════════════════════════════════════
// Play button: ⏸ while playing, ▶ when paused or stopped.
function setPlayButton(playing) {
  playBtn.textContent = playing ? '⏸' : '▶';
  playBtn.setAttribute('aria-label', playing ? 'Pause' : (isPaused ? 'Resume' : 'Play'));
}

// resume = true continues after a pause instead of starting over.
function startPlayback({ resume = false } = {}) {
  if (!beatData.length) return;
  const resuming = resume && isPaused;
  if (!resuming) { playIndex = 0; chordIndex = 0; }

  // An uploaded track replaces the synthesized instruments entirely —
  // it plays on its own, with the same severity-based distortion/pitch
  // effects applied directly to the real audio, instead of layering the
  // AI-generated bass/pad/lead/drums on top of it.
  const usingUploadedTrack = !!audioBuffer;
  const mode = usingUploadedTrack ? 'track' : 'synth';
  // The music picks up where it stopped only if its source is the same
  // as before the pause (no track added or removed in between).
  const sameMusic = resuming && playMode === mode;

  isPlaying = true; isPaused = false; playMode = mode;
  setPlayButton(true);

  if (usingUploadedTrack) {
    playAudioFile(sameMusic ? trackPos : 0);
  } else if (sameMusic && toneLoop) {
    Tone.getTransport().bpm.value = parseInt(bpmRange.value);
    Tone.getTransport().start();
  } else {
    initSynths();
    startLoop();
  }
  startPositionDisplay(sameMusic);
  startWavePulse();

  function tick() {
    if (playIndex >= beatData.length) { playIndex = 0; resetFx(); }
    const beat = beatData[playIndex];

    document.querySelectorAll('.cb-beat').forEach((el, i) =>
      el.classList.toggle('cb-beat--active', i === playIndex)
    );
    showWaveInfo(beat, { scroll: true });

    // Highlight active line in Monaco
    highlightActiveLine(beat.line);
    animateBeat(beat);

    if (beat.severity === 'clean') {
      resetFx();
    } else {
      applyFx(beat.severity);
      playEarcon(beat.severity);
      // accentBeat() triggers extra synth notes — skip it when an
      // uploaded track is carrying the audio instead.
      if (!usingUploadedTrack) accentBeat(beat.severity);
    }

    const stayMs = SEVERITY_FX[beat.severity]?.stayMs || 300;
    playIndex++;
    playTimer = setTimeout(tick, stayMs);
  }
  tick();
}

// Pause: everything holds still (music, highlighted line, position) until
// Play is pressed again.
function pausePlayback() {
  if (!isPlaying) return;
  updatePositionDisplay();            // bring the song position up to date
  isPlaying = false; isPaused = true;
  clearTimeout(playTimer);
  if (playMode === 'track') stopAudioFile();
  else { try { Tone.getTransport().pause(); } catch(e) {} }
  resetFx();
  setPlayButton(false);
  stopPositionDisplay(false);         // keep showing where it paused
  stopWavePulse();
}

function stopPlayback() {
  isPlaying = false; isPaused = false; playMode = null;
  clearTimeout(playTimer);
  stopLoop(); stopAudioFile(); resetFx();
  setPlayButton(false);
  document.querySelectorAll('.cb-beat').forEach(el => el.classList.remove('cb-beat--active'));
  stopPositionDisplay();
  stopWavePulse();
  showWaveInfo(null);
}

// ── Playback position (progress bar + label) ───
// Shows where the music is, not which code line is playing:
//  • uploaded track → song time, e.g. "1:23 / 3:45" (the bar fills over
//    the whole song, then starts again when the track loops)
//  • generated music → "Bar 3 · Beat 2" (the bar fills over each 4-bar
//    phrase, the length of the generated chord loop)
// The current code line is still highlighted in the editor and beat grid.
const PHRASE_BARS = 4;
let positionTimer = null;
let trackPos = 0;        // seconds into the uploaded track
let trackLastT = 0;      // audioContext time of the last update
let lastProgress = 0;

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function setProgress(fraction, label) {
  const pct = Math.max(0, Math.min(1, fraction)) * 100;
  // Jump straight back to the start when it wraps, instead of animating
  // backwards across the bar.
  progressFill.style.transition = pct < lastProgress ? 'none' : '';
  progressFill.style.width = `${pct.toFixed(1)}%`;
  progressFill.parentElement?.setAttribute('aria-valuenow', String(Math.round(pct)));
  lastProgress = pct;
  currentLine.textContent = label;
}

function updatePositionDisplay() {
  if (audioSource && audioBuffer && audioContext) {
    // The track's speed changes with the error effects, so add up the
    // time actually played at each speed.
    const now = audioContext.currentTime;
    trackPos += (now - trackLastT) * audioSource.playbackRate.value;
    trackLastT = now;
    const dur = audioBuffer.duration || 0;
    if (dur > 0) trackPos %= dur;
    setProgress(dur ? trackPos / dur : 0, `${formatTime(trackPos)} / ${formatTime(dur)}`);
    return;
  }
  const transport = (typeof Tone !== 'undefined') ? Tone.getTransport() : null;
  if (transport && transport.state === 'started') {
    const beatsPerBar = Number(transport.timeSignature) || 4;
    const quarters    = transport.ticks / transport.PPQ;
    const bar         = Math.floor(quarters / beatsPerBar);
    const beat        = Math.floor(quarters % beatsPerBar);
    const inPhrase    = (quarters % (PHRASE_BARS * beatsPerBar)) / (PHRASE_BARS * beatsPerBar);
    setProgress(inPhrase, `Bar ${bar + 1} · Beat ${beat + 1}`);
  }
}

function startPositionDisplay(resume = false) {
  stopPositionDisplay(false);
  if (!resume) trackPos = 0;
  trackLastT = audioContext ? audioContext.currentTime : 0;
  updatePositionDisplay();
  positionTimer = setInterval(updatePositionDisplay, 100);
}

function stopPositionDisplay(reset = true) {
  clearInterval(positionTimer);
  positionTimer = null;
  if (reset) {
    lastProgress = 0;
    setProgress(0, idlePositionLabel());
  }
}

// What the position shows while stopped: the start of the uploaded
// song (with its length), or the first beat of the generated music.
function idlePositionLabel() {
  if (audioBuffer) return `0:00 / ${formatTime(audioBuffer.duration || 0)}`;
  return 'Bar 1 · Beat 1';
}

playBtn.addEventListener('click', async () => {
  await Tone.start();
  if (audioContext) await audioContext.resume();
  applySoundSetting();
  if (isPlaying) { pausePlayback(); return; }
  startPlayback({ resume: isPaused });
  if (!soundOn() && window.toast) {
    toast('Sound is off, so the lines play silently. You can turn it on in Settings → Preferences.', 'info', { key: 'sound-off', silent: true });
  }
});

// Feature toggles changed in Settings (features.js).
document.addEventListener('bb:features', (e) => {
  const { name, on } = e.detail || {};
  if (name === 'sound') applySoundSetting();
  if (name === 'wave') {
    if (!on) stopWavePulse();
    else if (isPlaying) startWavePulse();
  }
});

stopBtn.addEventListener('click', () => { stopPlayback(); playIndex = 0; });

bpmRange.addEventListener('input', () => {
  bpmVal.textContent = bpmRange.value;
  updateBpmFill();
  if (isPlaying && playMode === 'track' && audioSource) {
    updatePositionDisplay();            // count the time played at the old speed
    setTrackRate(audioFxRate * trackSpeed());
  } else if (isPlaying) {
    Tone.getTransport().bpm.value = parseInt(bpmRange.value);
  }
});
bpmRange.addEventListener('change', () => {
  saveMusicPreference();
  if (window.toast) toast(`Tempo set to ${bpmRange.value} BPM`, 'info', { key: 'bpm', silent: true, duration: 2000 });
});

// ═══════════════════════════════════════════════
// ANALYZE
// ═══════════════════════════════════════════════
analyzeBtn.addEventListener('click', async () => {
  hideError();
  const code = getCode();
  const lang = langSelect.value;
  analyzeBtn.disabled = true;
  analyzeBtn.innerHTML = '⏳ Analyzing…';

  // Kick off the ML complexity call in parallel with the Gemini
  // analysis, but don't await it alongside it. It's a separate backend
  // (Node -> a Python service on :5000) that can be slow to respond or
  // just not running — awaiting both together (as a Promise.all) meant
  // the whole Analyze button, plus the Issues/Rhythm panels, sat on
  // "Analyzing…" until BOTH finished, even though only the Gemini
  // result is needed for the core feature. Starting it here without an
  // await means it's already in flight, but it no longer holds up
  // anything below — the ML panel fills in on its own once it settles.
  const mlPromise = fetchComplexity(code, lang);

  try {
    const result   = await analyzeWithBackend(code, lang);
    const language = result.language;
    const lines    = dropBlankLines(result.lines, code);
    if (!lines.length) throw new Error('There is no code to analyze, only blank lines.');
    // A picked language stays as it is. With Auto-detect, the language
    // list switches to the detected language (so Run and the next Analyze
    // use it), the editor's highlighting follows, and History saves it
    // (instead of always saving "javascript").
    let savedLang = lang, detectedNote = '';
    if (lang !== 'auto' && LANG_LABELS[lang]) {
      setMusicStatus(`✓ Checked as ${LANG_LABELS[lang]}`, '');
    }
    if (lang === 'auto') {
      const name = LANG_LABELS[language];
      if (name) {
        savedLang = language;
        langSelect.value = language;
        if (monacoEditor) monaco.editor.setModelLanguage(monacoEditor.getModel(), getMonacoLang(language));
        setMusicStatus(`🔍 Detected language: ${name} — switched to ${name}`, 'ok');
        detectedNote = `Detected language: ${name}. The language list is now set to ${name}. `;
      } else {
        savedLang = 'javascript';   // same fallback History always used
        setMusicStatus('🔍 Could not tell which language this is — pick it from the list for a stricter check', '');
      }
    }
    beatData = lines;
    analyzedCode = code;
    renderSequencer(lines);
    renderIssues(lines.filter(l => l.severity !== 'clean'));
    updateStats(lines);
    highlightEditorLines(lines);
    lastRisk = scoreLines(lines).riskLevel;
    announce(detectedNote + analysisSummary(lines, lastRisk));
    if (window.toast) {
      const found  = lines.filter(l => l.severity !== 'clean').length;
      const asLang = LANG_LABELS[langSelect.value] ? ` (${LANG_LABELS[langSelect.value]})` : '';
      toast(found ? `Analysis done${asLang}: ${found} issue${found === 1 ? '' : 's'} found.`
                  : `Analysis done${asLang}: no issues found.`,
            found ? 'warning' : 'success', { key: 'analyze', silent: true });
    }
    refreshGroove();
    // ✅ Save analysis session to history
    await saveAnalysisToHistory(code, savedLang, lines);
  } catch (err) {
    // The daily limit message comes with a link to the plans.
    showError(err.message || 'Analysis failed. Try again.', { plans: !!err.limitReached });
    if (window.toast) toast(err.limitReached ? 'Daily analysis limit reached.' : 'Analysis failed.', 'error', { key: 'analyze', silent: true });
    if (err.limitReached && window.refreshPlan) window.refreshPlan();
  } finally {
    analyzeBtn.disabled = false;
    analyzeBtn.innerHTML = '<span class="cb-btn__icon">▶</span> Analyze';
    updateAnalyzeBtn();
  }

  renderMlComplexity(await mlPromise);
});

async function analyzeWithBackend(code, lang) {
  let res;
  try {
    // With the login, the daily limit counts per account (and Student Pro
    // gets the advanced analysis); without it, per IP address.
    res = await fetch(`${BACKEND_URL}/analyze`, {
      method: 'POST',
      headers: cbToken ? authHeaders() : { 'Content-Type': 'application/json' },
      // hide_fixes: Fix suggestions turned off, so the server leaves out the
      // corrected lines (and fixing the code still earns Beat Points).
      body: JSON.stringify({ code, lang, hide_fixes: !!(window.BBFeatures && !BBFeatures.get('fixes')) })
    });
  } catch(e) {
    throw new Error('Cannot reach the server. Is the backend running?');
  }
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data?.error || `Server error (HTTP ${res.status})`);
    err.limitReached = !!data?.limit_reached;
    throw err;
  }
  const lines = data?.lines;
  if (!Array.isArray(lines) || !lines.length) throw new Error('Server returned no data. Try again.');
  fixesLocked = !!data.fixes_locked;
  if (data.beat_points && window.showBeatPointsEarned) showBeatPointsEarned(data.beat_points);
  return { lines, language: data.language || lang };
}

// ═══════════════════════════════════════════════
// RUN / OUTPUT PANEL (code execution via paiza.io's free guest runner)
// ═══════════════════════════════════════════════
// Every language in the list can run except Auto-detect (it has no fixed
// language); Run shows a message for it below.
const RUNNABLE_LANGS = new Set(['javascript', 'python', 'typescript', 'java', 'c', 'cpp', 'kotlin', 'php']);

function escOutputHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// Run opens the panel (restoring it if it was minimized, so the new
// output is in view); Close hides it; Minimize keeps only its header,
// with the status and run time, visible.
function showOutputPanel()  { outputPanel.hidden = false; setOutputMinimized(false); }
function closeOutputPanel() { outputPanel.hidden = true;  setOutputMinimized(false); }

function setOutputMinimized(minimized) {
  outputPanel.classList.toggle('cb-panel--minimized', minimized);
  if (!outputMinBtn) return;
  const label = minimized ? 'Restore output' : 'Minimize output';
  outputMinBtn.textContent = minimized ? '+' : '–';
  outputMinBtn.title = label;
  outputMinBtn.setAttribute('aria-label', label);
  outputMinBtn.setAttribute('aria-expanded', String(!minimized));
}

function renderOutputLoading() {
  outputStatus.textContent = '…';
  outputStatus.className = 'cb-badge';
  outputMeta.textContent = '';
  outputBody.innerHTML = `
    <div class="cb-empty-state">
      <span class="cb-empty-state__icon">⏳</span>
      <span>Running…</span>
    </div>`;
}

function renderOutputError(message) {
  outputStatus.textContent = 'Error';
  outputStatus.className = 'cb-badge cb-badge--error';
  outputMeta.textContent = '';
  outputBody.innerHTML = `<div class="cb-output-block__text cb-output-block__text--stderr">${escOutputHtml(message)}</div>`;
}

function renderOutputResult(result) {
  const ok = result.statusId === 3; // 3 = success (matches the backend's Accepted mapping)
  outputStatus.textContent = result.status || 'Done';
  outputStatus.className = 'cb-badge ' + (ok ? 'cb-badge--ok' : 'cb-badge--error');

  const metaParts = [];
  if (result.time)   metaParts.push(`${result.time}s`);
  if (result.memory) metaParts.push(`${Math.round(result.memory / 1024)}MB`);
  outputMeta.textContent = metaParts.join(' · ');

  const blocks = [];
  if (result.compileOutput?.trim()) {
    blocks.push(`<div><div class="cb-output-block__label">Compile output</div>
      <div class="cb-output-block__text cb-output-block__text--stderr">${escOutputHtml(result.compileOutput)}</div></div>`);
  }
  if (result.stdout?.trim()) {
    blocks.push(`<div><div class="cb-output-block__label">stdout</div>
      <div class="cb-output-block__text">${escOutputHtml(result.stdout)}</div></div>`);
  }
  if (result.stderr?.trim()) {
    blocks.push(`<div><div class="cb-output-block__label">stderr</div>
      <div class="cb-output-block__text cb-output-block__text--stderr">${escOutputHtml(result.stderr)}</div></div>`);
  }
  if (!blocks.length) {
    blocks.push(`<div class="cb-empty-state"><span class="cb-empty-state__icon">✓</span><span>Ran with no output</span></div>`);
  }
  outputBody.innerHTML = blocks.join('');
}

if (runBtn) {
  runBtn.addEventListener('click', async () => {
    const code = getCode();
    const lang = langSelect.value;

    if (!RUNNABLE_LANGS.has(lang)) {
      showOutputPanel();
      renderOutputError('Pick a specific language (not Auto-detect) before running.');
      if (window.toast) toast('Pick a specific language before running.', 'warning', { key: 'run' });
      return;
    }

    showOutputPanel();
    renderOutputLoading();
    runBtn.disabled = true;
    runBtn.innerHTML = '<span class="cb-btn__icon">⏳</span> Running…';

    try {
      const res = await fetch(`${BACKEND_URL}/execute`, {
        method:  'POST',
        headers: authHeaders(),
        body:    JSON.stringify({ code, lang })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `Server error (HTTP ${res.status})`);
      renderOutputResult(data);
      if (window.toast) {
        const ran = data.statusId === 3;
        toast(ran ? 'Code ran successfully.' : `Run finished with a problem: ${data.status || 'Error'}.`,
              ran ? 'success' : 'error', { key: 'run' });
      }
    } catch (err) {
      renderOutputError(err.message || 'Could not run the code. Try again.');
      if (window.toast) toast('Could not run the code.', 'error', { key: 'run' });
    } finally {
      runBtn.innerHTML = '<span class="cb-btn__icon">▶</span> Run';
      updateAnalyzeBtn();
    }
  });
}

if (outputCloseBtn) outputCloseBtn.addEventListener('click', closeOutputPanel);
if (outputMinBtn) outputMinBtn.addEventListener('click', () =>
  setOutputMinimized(!outputPanel.classList.contains('cb-panel--minimized')));

// ═══════════════════════════════════════════════
// ML COMPLEXITY (RF + NN + CodeBERT ensemble)
// ═══════════════════════════════════════════════
// Calls the /complexity route, which the Node backend proxies to the
// separate Python ML service on :5000. That service — and its models —
// exist and were trained, but nothing in the UI ever called it, so
// this always silently returned nothing. Resolves to null (never
// throws) so a slow or offline ML service can't break the main
// Gemini-based Analyze flow it runs alongside.
async function fetchComplexity(code, lang) {
  const viaBackend = await postComplexity(`${BACKEND_URL}/complexity`, code, lang, true);
  if (viaBackend) return viaBackend;          // the score, or { locked: true } on Free
  // Local route for checking: when the hosted backend can't reach an ML
  // service, ask one running on this computer (python main.py, port 5000).
  // On localhost the backend above already points there, so skip it.
  if (BACKEND_URL.startsWith('http://localhost')) return null;
  return postComplexity(`${LOCAL_ML_URL}/complexity`, code, lang);
}

const LOCAL_ML_URL = 'http://localhost:5000';

async function postComplexity(url, code, lang, withLogin = false) {
  try {
    const res = await fetch(url, {
      method:  'POST',
      headers: withLogin && cbToken ? authHeaders() : { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ code, lang })
    });
    const data = await res.json();
    // The defect-risk score is a Student Pro feature.
    if (res.status === 403 && data?.locked) return { locked: true };
    if (!res.ok) {
      console.warn('ML complexity unavailable at', url, data?.error || data?.detail || res.status);
      return null;
    }
    return data;
  } catch (err) {
    console.warn('Could not reach ML complexity service at', url, err.message);
    return null;
  }
}

function renderMlComplexity(result) {
  if (!mlComplexityEl || !mlUnavailableEl) return;
  if (mlLockedEl) mlLockedEl.hidden = !result?.locked;
  if (result?.locked) {
    mlComplexityEl.hidden  = true;
    mlUnavailableEl.hidden = true;
    return;
  }
  if (!result) {
    mlComplexityEl.hidden  = true;
    mlUnavailableEl.hidden = false;
    return;
  }
  mlUnavailableEl.hidden = true;
  mlComplexityEl.hidden  = false;

  const risk = result.risk_level || 'low';
  mlRiskBadge.textContent = risk.replace('_', ' ');
  mlRiskBadge.className   = `cb-ml__badge cb-ml__badge--${risk}`;
  mlScore.textContent     = `${Math.round((result.fusion_score || 0) * 100)}% defect risk`;
  mlLang.textContent      = result.language_used || '';
  mlSummary.textContent   = result.summary || '';
}

// Severity-weighted score (warning 0.1, error 0.3, critical 0.6 per line)
// and its risk level. Used for History and for Magenta's temperature.
function scoreLines(lines) {
  const count = sev => lines.filter(l => l.severity === sev).length;
  const raw = lines.length
    ? (count('warning') * 0.1 + count('error') * 0.3 + count('critical') * 0.6) / lines.length
    : 0;
  const fusionScore = Math.min(parseFloat(raw.toFixed(4)), 1.0);
  let riskLevel = 'low';
  if      (fusionScore >= 0.76) riskLevel = 'critical';
  else if (fusionScore >= 0.51) riskLevel = 'high';
  else if (fusionScore >= 0.26) riskLevel = 'medium';
  return { fusionScore, riskLevel };
}

// ═══════════════════════════════════════════════
// MAGENTA GROOVE + MUSIC PREFERENCES
// ═══════════════════════════════════════════════
// Asks magenta.js for a groove that continues the current style, sized to
// the latest analysis' risk. Playback never waits for it: until it arrives
// (or if Magenta can't load) the style's own patterns play.
async function refreshGroove() {
  if (!window.BugBeatMagenta || !lastRisk) return;
  const request = ++grooveRequest;
  const style = getStyle();
  const groove = await BugBeatMagenta.generate({
    loopPattern: style.loopPattern, leadNotes: style.leadNotes, risk: lastRisk
  });
  if (request !== grooveRequest) return;   // style or code changed meanwhile
  if (!groove) {
    setMusicStatus('Using the preset groove (Magenta could not load)', '');
    return;
  }
  magentaGroove = groove;
  updateNowPlaying();
  setMusicStatus(`🥁 New Magenta groove ready (${groove.risk} risk code)`, 'ok');
  saveMusicPreference();
}

// Remembers the style, tempo and latest groove on the server, so they come
// back on the next login, on any device.
async function saveMusicPreference() {
  const key = styleSelect?.value;
  if (!key || !STYLE_PRESETS[key]) return;
  try {
    await fetch(`${BACKEND_URL}/music-preferences/save`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        search_query:    `preset:${key}`,
        style_name:      key,
        bpm:             parseInt(bpmRange.value, 10),
        oscillator_type: getStyle().oscillatorType,
        drum_pattern:    magentaGroove
      })
    });
  } catch (e) {
    console.warn('Could not save music preference:', e.message);
  }
}

// Restores the latest saved style, tempo and groove after login.
async function recallMusicPreference() {
  try {
    const res = await fetch(`${BACKEND_URL}/music-preferences`, { headers: authHeaders() });
    if (!res.ok) return;
    // newest first; id breaks ties between saves made in the same second
    const latest = ((await res.json()).preferences || []).sort((a, b) => b.id - a.id)[0];
    if (!latest || !STYLE_PRESETS[latest.style_name] || !styleSelect) return;
    styleSelect.value = latest.style_name;
    applyMusicStyle(latest.style_name, { announce: false });
    if (latest.bpm) {
      bpmRange.value = latest.bpm;
      bpmVal.textContent = bpmRange.value;
      updateBpmFill();
    }
    if (latest.drum_pattern?.drums && latest.drum_pattern?.lead) {
      magentaGroove = latest.drum_pattern;
      updateNowPlaying();
    }
  } catch (e) {
    console.warn('Could not load music preferences:', e.message);
  }
}
if (cbToken) recallMusicPreference();

// ═══════════════════════════════════════════════
// SAVE ANALYSIS TO HISTORY
// ═══════════════════════════════════════════════
// Blank lines (empty or only spaces) are not code: they get no beat, are
// not counted as clean lines and do not lower the risk score. A blank line
// is kept only when the analysis reports a problem on it (for example a
// missing closing brace after the last line).
function dropBlankLines(lines, code) {
  const src = code.split('\n');
  return lines.filter(l => l.severity !== 'clean' || (src[l.line - 1] ?? '').trim() !== '');
}

async function saveAnalysisToHistory(code, lang, lines) {
  try {
    // ── Compute counts ──────────────────────────
    const cleanCount    = lines.filter(l => l.severity === 'clean').length;
    const warningCount  = lines.filter(l => l.severity === 'warning').length;
    const errorCount    = lines.filter(l => l.severity === 'error').length;
    const criticalCount = lines.filter(l => l.severity === 'critical').length;
    const issuesFound   = warningCount + errorCount + criticalCount;
    // All lines of the submitted code, blank ones included (the counts
    // above cover only the code lines).
    const totalLines    = code.split('\n').length;

    const { fusionScore, riskLevel } = scoreLines(lines);

    // ── Build issues array ──────────────────────
    const issues = lines
      .filter(l => l.severity !== 'clean')
      .map(l => ({
        line_number:  l.line,
        severity:     l.severity,
        description:  l.message || '',
        code_snippet: '',
        suggestion:   l.suggestion || '',
        fix:          l.fix || ''
      }));

    // ── Build beat grid array ───────────────────
    const beatGrid = lines.map((l, i) => ({
      line_number:   l.line,
      severity:      l.severity,
      beat_position: i
    }));

    // ── POST to backend ─────────────────────────
    const res = await fetch(`${BACKEND_URL}/history/save`, {
      method:  'POST',
      headers: authHeaders(),
      body:    JSON.stringify({
        language:       lang === 'auto' ? 'javascript' : lang,
        total_lines:    totalLines,
        issues_found:   issuesFound,
        clean_count:    cleanCount,
        warning_count:  warningCount,
        error_count:    errorCount,
        critical_count: criticalCount,
        fusion_score:   fusionScore,
        risk_level:     riskLevel,
        code_snippet: code,
        issues:         issues,
        beat_grid:      beatGrid
      })
    });

    if (!res.ok) {
      const data = await res.json();
      console.warn('History save failed:', data?.error || res.status);
      if (cbToken && window.toast) toast('This analysis could not be saved to History.', 'warning');
    }

  } catch (err) {
    // Never interrupts the user; only a small notice.
    console.warn('Could not save analysis to history:', err.message);
    if (cbToken && window.toast) toast('This analysis could not be saved to History.', 'warning');
  }
}

// ═══════════════════════════════════════════════
// DEMO SAMPLES
// ═══════════════════════════════════════════════
const DEMOS = {
  clean: { lang: 'javascript', code:
`// Clean code — well-structured, no issues
function calculateArea(width, height) {
  if (width <= 0 || height <= 0) {
    throw new Error('Dimensions must be positive');
  }
  return width * height;
}

function formatCurrency(amount, currency = 'USD') {
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency
  }).format(amount);
}

function getDiscount(price, percent) {
  const discount = (percent / 100) * price;
  return Math.max(0, price - discount);
}

const area = calculateArea(10, 5);
const price = getDiscount(100, 20);
console.log('Area: ' + area);
console.log('Price: ' + formatCurrency(price));`},

  warnings: { lang: 'javascript', code:
`// Minor warnings — works but has bad practices
function getUserData(id) {
  var userData = null
  var url = "http://api.example.com/users/" + id
  fetch(url).then(function(response) {
    return response.json()
  }).then(function(data) {
    userData = data
  })
  return userData
}

function processItems(items) {
  var result = []
  for (var i = 0; i < items.length; i++) {
    var item = items[i]
    if (item != null) result.push(item.name)
  }
  return result
}

var x = 10
var y = 20
console.log(x + y)`},

  errors: { lang: 'javascript', code:
`// Logic errors — incorrect behavior
function calculateTotal(items) {
  let total = 0
  for (let i = 0; i <= items.length; i++) {
    total += items[i].price * items[i].qty
  }
  return totall
}

function applyDiscount(total, discount) {
  if (discount = 0) return total
  return total - (total * discount / 100)
}

function isEven(num) { return num % 2 === 1 }
function reverseString(str) { return str.split('').sort().join('') }

console.log(isEven(4))
console.log(reverseString("hello"))`},

  critical: { lang: 'javascript', code:
`// Critical issues — crashes and security risks
function loginUser(username, password) {
  const query = "SELECT * FROM users WHERE username='" + username + "' AND password='" + password + "'"
  return db.execute(query)
}

function processPayment(user) {
  const card = user.paymentDetails.card
  console.log("Card: " + card.number)
  eval(user.promoCode)
}

function divide(a, b) { return a / b }

const data = null
console.log(data.name)
divide(10, 0)`},

  mixed: { lang: 'javascript', code:
`// Mixed — all severity levels
function fetchUserOrders(userId) {
  var url = "http://api.example.com/orders?user=" + userId
  if (userId = null) return []
  const response = fetch(url)
  const orders = response.json()
  let total = 0
  for (let i = 0; i <= orders.length; i++) {
    total += orders[i].amount
  }
  const query = "SELECT * FROM orders WHERE id=" + userId
  db.execute(query)
  return totaal
}

function formatDate(date) {
  var d = new Date(date)
  return d.toLocaleDateString()
}

const user = null
console.log(user.name)
console.log(fetchUserOrders(42))`}
};

// ═══════════════════════════════════════════════
// UTILS
// ═══════════════════════════════════════════════
function updateAnalyzeBtn() {
  const empty = getCode().trim().length === 0;
  // Run needs an Analyze of the code exactly as it is now.
  const analyzed = !empty && analyzedCode !== null && getCode() === analyzedCode;
  analyzeBtn.disabled = empty;
  if (exportCodeBtn) exportCodeBtn.disabled = empty;
  if (runBtn) runBtn.disabled = !analyzed;
  // Hover tips say why a button can't be pressed yet.
  setTip(analyzeBtn, empty ? 'Add some code first' : 'Check your code for issues');
  if (runBtn) setTip(runBtn, empty ? 'Add some code first'
                           : analyzed ? 'Run the code and show its output'
                           : 'Analyze the code first');
  // Hint over the empty editor. Only a truly empty editor counts, so a
  // few blank lines still hide it (the hint would sit on top of them).
  const placeholder = document.getElementById('editor-placeholder');
  if (placeholder) placeholder.hidden = getCode().length > 0;
}

// ── Export code ────────────────────────────────
// Downloads the editor's code as a file with the language's extension
// (a Java file is named after its public class so it compiles as is).
const CODE_EXT = { javascript: 'js', python: 'py', typescript: 'ts', java: 'java',
                   c: 'c', cpp: 'cpp', kotlin: 'kt', php: 'php' };
function exportCode() {
  const code = getCode();
  if (!code.trim()) return;
  const lang = langSelect.value;
  const ext  = CODE_EXT[lang] || 'txt';
  let name = 'bugbeat-code';
  if (lang === 'java') name = (code.match(/public\s+(?:final\s+|abstract\s+)*class\s+(\w+)/) || [])[1] || 'Main';
  const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement('a'), { href: url, download: `${name}.${ext}` });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  announce(`Code exported as ${name}.${ext}.`);
  if (window.toast) toast(`Code exported as ${name}.${ext}`, 'success', { key: 'export' });
}
if (exportCodeBtn) exportCodeBtn.addEventListener('click', exportCode);

// A session reopened from History counts as analyzed (its results are on
// screen), so Run is available for it right away.
function markAnalyzed() {
  analyzedCode = getCode();
  updateAnalyzeBtn();
}
window.markAnalyzed = markAnalyzed;

// Sets the hover tip of a button. The tip lives on the button's .cb-tip
// wrapper: a disabled button is faded out, which would fade the tip too.
function setTip(btn, text) {
  const wrap = btn?.closest('.cb-tip');
  if (wrap) wrap.dataset.tip = text;
}

// "try a demo" link in the empty editor: loads the mixed demo.
document.getElementById('editor-demo-btn')?.addEventListener('click', () => {
  if (!demoSelect) return;
  demoSelect.value = 'mixed';
  demoSelect.dispatchEvent(new Event('change'));
  monacoEditor?.focus();
});

if (clearBtn) {
  clearBtn.addEventListener('click', () => {
    if (monacoEditor) monacoEditor.setValue('');
    lineCount.textContent = '0 lines';
    clearDecorations();
    updateAnalyzeBtn();
    // A failed Analyze (empty code, backend unreachable, etc.) leaves the
    // red error banner up — Clear resets everything else back to a blank
    // slate, so the stale error shouldn't be the one thing left behind.
    hideError();
    if (mlComplexityEl)  mlComplexityEl.hidden  = true;
    if (mlUnavailableEl) mlUnavailableEl.hidden = true;
    if (mlLockedEl)      mlLockedEl.hidden      = true;
    clearResults();
    if (window.toast) toast('Cleared the code and the results.', 'info', { key: 'clear', silent: true });
  });
}

// Clear also empties the results of the last analysis: the music stops
// (there are no beats left to play), and the Issues panel, the Rhythm
// panel and the counts go back to how they look before any analysis.
function clearResults() {
  analyzedCode = null;
  updateAnalyzeBtn();
  stopPlayback();
  playIndex = 0;
  beatData  = [];
  lastRisk  = null;
  issueCount.textContent = '0';
  issueList.removeAttribute('role');
  issueList.removeAttribute('aria-label');
  issueList.innerHTML = ISSUES_EMPTY_HTML;
  sequencer.innerHTML = SEQUENCER_EMPTY_HTML;
  ['clean', 'warning', 'error', 'critical'].forEach(sev => {
    const el = document.getElementById(`stat-${sev}`);
    if (el) el.textContent = '—';
  });
  announce('Cleared the code and the analysis results.');
}

if (demoSelect) {
  demoSelect.addEventListener('change', () => {
    const key  = demoSelect.value;
    if (!key) return;
    const demo = DEMOS[key];
    if (!demo) return;
    // The option's name without its emoji, e.g. "Logic errors".
    const label = (demoSelect.selectedOptions[0]?.textContent || '').replace(/^[^\p{L}]+/u, '');
    langSelect.value = demo.lang;
    setCode(demo.code, demo.lang);
    clearDecorations();
    hideError(); // loading a fresh demo is also a fresh start
    demoSelect.value = '';
    if (window.toast) toast(`Loaded the "${label}" demo. Press Analyze to check it.`, 'info', { key: 'demo' });
  });
}

langSelect.addEventListener('change', (e) => {
  if (monacoEditor) {
    monaco.editor.setModelLanguage(
      monacoEditor.getModel(),
      getMonacoLang(langSelect.value)
    );
  }
  // Only when the user picked it (not when the saved default is applied).
  if (e.isTrusted && window.toast) {
    toast(`Language: ${langSelect.selectedOptions[0]?.textContent || langSelect.value}`, 'info', { key: 'lang', silent: true });
  }
});

function showError(msg, { plans = false } = {}) {
  errorBannerMsg.textContent = msg;
  const action = document.getElementById('error-banner-action');
  if (action) action.hidden = !plans;
  errorBanner.hidden = false;
}
function hideError() {
  errorBanner.hidden = true;
  errorBannerMsg.textContent = '';
  const action = document.getElementById('error-banner-action');
  if (action) action.hidden = true;
}

// ── Rhythm panel: waveform ─────────────────────
// One bar per code line. Bar height and colour show the severity (clean
// short → critical tallest). Hovering/focusing a bar shows its line below
// the wave; clicking it jumps to that line. While music plays, the bar
// being played lights up and all bars pulse with the music's volume.
const SEVERITY_LABEL = { clean: 'Clean', warning: 'Warning', error: 'Error', critical: 'Critical' };
const WAVE_SYMBOL    = { warning: '!', error: '✕', critical: '\u203C\uFE0E' };
let waveHoverLine = null;   // line under the mouse/keyboard focus, if any

function waveSummary() {
  const issues = beatData.filter(b => b.severity !== 'clean').length;
  return `${beatData.length} code line${beatData.length === 1 ? '' : 's'} · ` +
         `${issues} issue${issues === 1 ? '' : 's'} — hover a bar to see its line`;
}

// Shows one line's details under the wave (or the summary when beat is
// null). While hovering, the hovered bar wins over the playing one.
function showWaveInfo(beat, { scroll = false, fromHover = false } = {}) {
  const info = document.getElementById('wave-info');
  if (!info) return;
  if (!fromHover && waveHoverLine !== null) return;
  if (!beat) {
    info.className = 'cb-wave__info';
    info.textContent = beatData.length ? waveSummary() : '';
    return;
  }
  info.className = `cb-wave__info cb-wave__info--${beat.severity}`;
  info.textContent = `Line ${beat.line} · ${SEVERITY_LABEL[beat.severity] || beat.severity}` +
                     (beat.message ? ` — ${beat.message}` : '');
  if (scroll) {
    const bar = sequencer.querySelector(`.cb-beat[data-line="${beat.line}"]`);
    const wave = sequencer.querySelector('.cb-wave');
    if (bar && wave) {
      // Keep it in view horizontally without scrolling the whole page.
      const left = bar.offsetLeft - wave.clientWidth / 2 + bar.offsetWidth / 2;
      wave.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
    }
  }
}

// Draws the rhythm waveform: one colored bar per line of code.
function renderSequencer(lines) {
  sequencer.innerHTML = '';
  const wave = document.createElement('div');
  wave.className = 'cb-wave';
  const bars = document.createElement('div');
  bars.className = 'cb-wave__bars';

  lines.forEach((b, i) => {
    const bar = document.createElement('div');
    bar.className = `cb-beat cb-beat--${b.severity}`;
    // Three thin bars, plus the severity symbol on a flagged line.
    bar.innerHTML = '<i class="cb-beat__bar"></i><i class="cb-beat__bar"></i><i class="cb-beat__bar"></i>' +
      (WAVE_SYMBOL[b.severity] ? `<span class="cb-beat__sym" aria-hidden="true">${WAVE_SYMBOL[b.severity]}</span>` : '');
    bar.setAttribute('role', 'listitem');
    bar.setAttribute('data-line', b.line);
    bar.setAttribute('tabindex', '0');
    bar.setAttribute('aria-label', `Line ${b.line}, ${SEVERITY_LABEL[b.severity] || b.severity}${b.message ? ': ' + b.message : ''}`);
    bar.title = `Line ${b.line} · ${SEVERITY_LABEL[b.severity] || b.severity}${b.message ? ' — ' + b.message : ''}`;
    // How strongly this bar reacts to the volume pulse (varies per bar so
    // the wave moves like an equalizer instead of all at once).
    bar.style.setProperty('--k', (0.3 + ((i * 37) % 11) / 20).toFixed(2));

    const jump = () => {
      highlightIssue(b.line);
      if (monacoEditor) monacoEditor.revealLineInCenter(b.line);
    };
    bar.addEventListener('click', jump);
    bar.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jump(); }
    });
    const hoverOn  = () => { waveHoverLine = b.line; showWaveInfo(b, { fromHover: true }); };
    const hoverOff = () => {
      waveHoverLine = null;
      const playing = isPlaying ? beatData[(playIndex - 1 + beatData.length) % beatData.length] : null;
      showWaveInfo(playing);
    };
    bar.addEventListener('mouseenter', hoverOn);
    bar.addEventListener('focus', hoverOn);
    bar.addEventListener('mouseleave', hoverOff);
    bar.addEventListener('blur', hoverOff);
    bars.appendChild(bar);
  });

  wave.appendChild(bars);
  const info = document.createElement('div');
  info.id = 'wave-info';
  info.className = 'cb-wave__info';
  info.setAttribute('aria-hidden', 'true');
  sequencer.append(wave, info);
  waveHoverLine = null;
  showWaveInfo(null);

  animateIn([...bars.children], '--enter');

  playBtn.disabled = false;
  stopBtn.disabled = false;
  setTip(playBtn, 'Play / pause');
  setTip(stopBtn, 'Stop and go back to the start');
}

// ── Waveform pulse ─────────────────────────────
// Reads the music's volume about 30 times a second and passes it to the
// bars as --pulse (0–1). Skipped for users who prefer reduced motion.
let pulseFrame = null;
let pulseMeter = null;
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

function currentLevel() {
  if (audioSource && audioAnalyser) {
    const data = new Float32Array(audioAnalyser.fftSize);
    audioAnalyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    return Math.min(1, Math.sqrt(sum / data.length) * 3.5);
  }
  if (typeof Tone !== 'undefined') {
    if (!pulseMeter) {
      try {
        pulseMeter = new Tone.Meter({ normalRange: true, smoothing: 0.7 });
        Tone.getDestination().connect(pulseMeter);
      } catch (e) { return 0; }
    }
    const v = pulseMeter.getValue();
    return Math.min(1, (Array.isArray(v) ? Math.max(...v) : v) * 2.5);
  }
  return 0;
}

// The music's spectrum, as levels 0–1 from low to high pitch, so each
// bar can move with its own part of the sound (like an equalizer).
let toneFFT = null, specBytes = null;
function currentSpectrum() {
  if (audioSource && audioAnalyser) {
    if (!specBytes || specBytes.length !== audioAnalyser.frequencyBinCount) {
      specBytes = new Uint8Array(audioAnalyser.frequencyBinCount);
    }
    audioAnalyser.getByteFrequencyData(specBytes);
    // Bins 1–48 cover about 40 Hz to 2 kHz, where most of the music is.
    return Array.from(specBytes.subarray(1, 49), v => v / 255);
  }
  if (typeof Tone !== 'undefined') {
    try {
      if (!toneFFT) {
        toneFFT = new Tone.Analyser('fft', 128);
        Tone.getDestination().connect(toneFFT);
      }
      const db = toneFFT.getValue();
      return Array.from(db.subarray(1, 33), v => Math.max(0, Math.min(1, (v + 85) / 65)));
    } catch (e) { return null; }
  }
  return null;
}

function startWavePulse() {
  stopWavePulse();
  if (reduceMotion?.matches) return;
  if (window.BBFeatures && !BBFeatures.get('wave')) return;   // waveform turned off
  let last = 0;
  let amps = null;
  const step = (t) => {
    if (t - last > 33) {
      last = t;
      const wave = sequencer.querySelector('.cb-wave');
      if (wave) {
        wave.style.setProperty('--pulse', currentLevel().toFixed(3));
        // Each bar follows one band of the spectrum: low sounds in the
        // middle of the wave, higher ones towards the edges, so it peaks
        // in the centre like a sound wave. Smoothed so it flows.
        const bars = wave.querySelectorAll('.cb-beat');
        const spec = bars.length <= 600 ? currentSpectrum() : null;
        if (spec && spec.length) {
          if (!amps || amps.length !== bars.length) amps = new Float32Array(bars.length);
          const mid = (bars.length - 1) / 2 || 1;
          bars.forEach((bar, i) => {
            const p = Math.abs(i - mid) / mid;
            const v = spec[Math.min(spec.length - 1, Math.floor(p * (spec.length - 1)))];
            amps[i] = amps[i] * 0.55 + v * 0.45;
            bar.style.setProperty('--amp', amps[i].toFixed(2));
          });
        }
      }
    }
    pulseFrame = requestAnimationFrame(step);
  };
  pulseFrame = requestAnimationFrame(step);
}

function stopWavePulse() {
  if (pulseFrame) cancelAnimationFrame(pulseFrame);
  pulseFrame = null;
  const wave = sequencer.querySelector('.cb-wave');
  if (!wave) return;
  wave.style.setProperty('--pulse', '0');
  wave.querySelectorAll('.cb-beat').forEach(bar => bar.style.removeProperty('--amp'));
}

// ── Visual feedback (Motion) ───────────────────
// Motion (formerly Framer Motion) animates the visual cues that go with
// the sound: every beat kicks its bar on the waveform (harder for worse
// lines), a flagged line shakes its issue card into view, and new results
// ease in. Skipped for reduced motion, or if the library didn't load.
const HIT  = { clean: 0.2, warning: 0.35, error: 0.5, critical: 0.7 };
const SHAKE = { warning: 3, error: 6, critical: 10 };
const motionReady = () => !!window.Motion && !reduceMotion?.matches;

function animateBeat(beat) {
  if (!motionReady()) return;
  const bar = sequencer.querySelector(`.cb-beat[data-line="${beat.line}"]`);
  if (bar) Motion.animate(bar, { '--hit': [HIT[beat.severity] || 0.2, 0] }, { duration: 0.35, ease: 'easeOut' });
  const px = SHAKE[beat.severity];
  const card = px && issueList.querySelector(`.cb-issue[data-line="${beat.line}"]`);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    Motion.animate(card, { x: [0, -px, px, -px / 2, px / 2, 0] }, { duration: 0.4 });
  }
}

// Bars grow in (prop '--enter'), issue cards fade and slide up, one after another.
function animateIn(els, prop) {
  if (!motionReady() || !els.length) return;
  const keyframes = prop ? { [prop]: [0, 1] } : { opacity: [0, 1], y: [8, 0] };
  Motion.animate(els, keyframes, { duration: 0.3, delay: Motion.stagger(prop ? 0.008 : 0.04) });
}

function highlightIssue(lineNum) {
  document.querySelectorAll('.cb-issue').forEach(el => el.style.outline = '');
  const match = issueList.querySelector(`[data-line="${lineNum}"]`);
  if (match) {
    match.style.outline = '2px solid var(--accent)';
    match.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function updateStats(lines) {
  const count = sev => lines.filter(l => l.severity === sev).length;
  document.getElementById('stat-clean').textContent    = count('clean');
  document.getElementById('stat-warning').textContent  = count('warning');
  document.getElementById('stat-error').textContent    = count('error');
  document.getElementById('stat-critical').textContent = count('critical');
}

function renderIssues(issues) {
  issueCount.textContent = issues.length;
  if (!issues.length) {
    issueList.removeAttribute('role');
    issueList.innerHTML = '<div class="cb-empty-state"><span class="cb-empty-state__icon">✓</span><span>No issues found — great code!</span></div>';
    return;
  }
  // Text from the AI is escaped before it goes into the page.
  const esc = escOutputHtml;
  issueList.setAttribute('role', 'list');
  issueList.setAttribute('aria-label', `${issues.length} detected issue${issues.length === 1 ? '' : 's'}`);
  issueList.innerHTML = issues.map((iss, i) => `
    <div class="cb-issue cb-issue--${esc(iss.severity)}" data-line="${Number(iss.line) || 0}"
         role="listitem" tabindex="0"
         aria-label="${esc(`Line ${Number(iss.line) || 0}, ${iss.severity}: ${iss.message || ''}. Press Enter to go to this line.`)}">
      <span class="cb-issue__line">Line ${Number(iss.line) || 0}</span>
      <span class="cb-issue__severity">${esc(iss.severity)}</span>
      <p class="cb-issue__msg">${esc(iss.message)}</p>
      ${iss.suggestion ? `
        <div class="cb-issue__suggest">
          <span class="cb-issue__suggest-label">💡 How to fix</span>
          <p class="cb-issue__suggest-text">${esc(iss.suggestion)}</p>
        </div>` : ''}
      ${iss.fix ? `
        <div class="cb-issue__fix">
          <pre class="cb-issue__fix-code"><code>${esc(iss.fix)}</code></pre>
          <button type="button" class="cb-issue__copy" data-fix="${i}" title="Copy the fixed line" aria-label="Copy the fixed line for line ${Number(iss.line) || 0}">Copy</button>
        </div>` : (fixesLocked && iss.suggestion ? `
        <div class="cb-issue__locked">🔒 The corrected line is part of Student Pro. <a href="plans.html">See plans</a></div>` : '')}
    </div>`).join('');

  // Copy the suggested line (without jumping to the line in the editor).
  issueList.querySelectorAll('.cb-issue__copy').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const text = issues[Number(btn.dataset.fix)]?.fix || '';
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied!';
        announce('Fixed line copied.');
        if (window.toast) toast('Fixed line copied.', 'success', { key: 'copy', silent: true });
      } catch {
        btn.textContent = 'Copy failed';
        announce('Could not copy the fixed line.');
        if (window.toast) toast('Could not copy the fixed line.', 'error', { key: 'copy', silent: true });
      }
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    });
  });

  animateIn(issueList.querySelectorAll('.cb-issue'));

  issueList.querySelectorAll('.cb-issue').forEach(el => {
    // Keyboard: Enter or Space on the card does the same as clicking it
    // (but not when the focus is on its Copy button).
    el.addEventListener('keydown', (e) => {
      if (e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); el.click(); }
    });
    el.addEventListener('click', () => {
      const line = parseInt(el.dataset.line);
      if (monacoEditor) monacoEditor.revealLineInCenter(line);
      document.querySelectorAll('.cb-beat').forEach((beat, i) => {
        beat.classList.toggle('cb-beat--active', beatData[i]?.line === line);
      });
      const b = beatData.find(x => x.line === line);
      if (b) showWaveInfo(b, { scroll: true });
    });
  });
}

// ═══════════════════════════════════════════════
// MONACO INIT — must be last, wraps everything
// ═══════════════════════════════════════════════
require(['vs/editor/editor.main'], function () {

  // Define Codebeat dark theme for Monaco
  monaco.editor.defineTheme('codebeat-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment',   foreground: '4a5060', fontStyle: 'italic' },
      { token: 'keyword',   foreground: '1de4a8', fontStyle: 'bold'   },
      { token: 'string',    foreground: 'e0a36b' },
      { token: 'number',    foreground: 'b5cea8' },
      { token: 'function',  foreground: '7ecfff' },
      { token: 'variable',  foreground: 'e8eaf0' },
      { token: 'type',      foreground: '4ec9b0' },
    ],
    colors: {
      'editor.background':          '#0d0f12',
      'editor.foreground':          '#e8eaf0',
      'editorLineNumber.foreground':'#3a3f4b',
      'editorLineNumber.activeForeground': '#1de4a8',
      'editor.lineHighlightBackground':    '#13161b',
      'editorCursor.foreground':    '#1de4a8',
      'editor.selectionBackground': '#1de4a830',
      'editorGutter.background':    '#0d0f12',
      'scrollbarSlider.background': '#2a2e3880',
      'minimap.background':         '#0d0f12',
    }
  });

  // Define Codebeat light theme for Monaco (mirrors codebeat-dark, but
  // with colors picked for good contrast on a light background)
  monaco.editor.defineTheme('codebeat-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment',   foreground: '8a8f9c', fontStyle: 'italic' },
      { token: 'keyword',   foreground: '0c8f63', fontStyle: 'bold'   },
      { token: 'string',    foreground: 'a1650f' },
      { token: 'number',    foreground: '2f7d5a' },
      { token: 'function',  foreground: '1768c4' },
      { token: 'variable',  foreground: '1b1e24' },
      { token: 'type',      foreground: '0e7a68' },
    ],
    colors: {
      'editor.background':          '#ffffff',
      'editor.foreground':          '#1b1e24',
      'editorLineNumber.foreground':'#a9adb8',
      'editorLineNumber.activeForeground': '#0c8f63',
      'editor.lineHighlightBackground':    '#f0f2f5',
      'editorCursor.foreground':    '#0c8f63',
      'editor.selectionBackground': '#0ea47230',
      'editorGutter.background':    '#ffffff',
      'scrollbarSlider.background': '#d7dbe280',
      'minimap.background':         '#ffffff',
    }
  });

  // The editor takes its colours from the page's current theme (the CSS
  // variables in style.css), so every theme in Appearance — not just
  // light and dark — gets a matching editor. Syntax colours come from the
  // light or dark base theme above; background, text, line numbers,
  // cursor and keywords follow the theme.
  function cssColor(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
  }
  function monacoThemeForPage() {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const baseName = isLight ? 'codebeat-light' : 'codebeat-dark';
    // Themes and colour vision modes build the editor colours from the page.
    if (!document.documentElement.hasAttribute('data-palette') &&
        !document.documentElement.hasAttribute('data-cvd')) return baseName;

    const bg     = cssColor('--bg', isLight ? '#ffffff' : '#0d0f12');
    const panel  = cssColor('--bg-panel', bg);
    const text   = cssColor('--text', isLight ? '#1b1e24' : '#e8eaf0');
    const muted  = cssColor('--text-muted', '#6b7180');
    const accent = cssColor('--accent', '#1de4a8');
    const border = cssColor('--border', '#2a2e38');
    monaco.editor.defineTheme('codebeat-palette', {
      base: isLight ? 'vs' : 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment',  foreground: muted.slice(1), fontStyle: 'italic' },
        { token: 'keyword',  foreground: accent.slice(1), fontStyle: 'bold' },
        { token: 'variable', foreground: text.slice(1) },
      ],
      colors: {
        'editor.background':                 bg,
        'editor.foreground':                 text,
        'editorLineNumber.foreground':       muted + '99',
        'editorLineNumber.activeForeground': accent,
        'editor.lineHighlightBackground':    panel,
        'editorCursor.foreground':           accent,
        'editor.selectionBackground':        accent + '30',
        'editorGutter.background':           bg,
        'scrollbarSlider.background':        border + '80',
        'minimap.background':                bg,
      }
    });
    return 'codebeat-palette';
  }

  // Exposed so theme.js / appearance.js can switch Monaco's theme when the
  // page's theme changes.
  window.setMonacoTheme = function () {
    monaco.editor.setTheme(monacoThemeForPage());
  };

  // Code font size chosen in Appearance (appearance.js), 13px by default.
  let savedCodeSize = 13;
  try {
    const v = parseInt(localStorage.getItem('cb-code-size'), 10);
    if (v >= 10 && v <= 24) savedCodeSize = v;
  } catch (e) {}

  // Mount Monaco
  monacoEditor = monaco.editor.create(document.getElementById('monaco-editor'), {
    value:              '',
    language:           'javascript',
    theme:              monacoThemeForPage(),
    fontSize:           savedCodeSize,
    fontFamily:         "'JetBrains Mono', 'Fira Code', 'Courier New', monospace",
    lineNumbers:        'on',
    glyphMargin:        true,
    folding:            true,
    minimap:            { enabled: true },
    scrollBeyondLastLine: false,
    automaticLayout:    true,
    wordWrap:           'on',
    renderLineHighlight:'all',
    cursorBlinking:     'smooth',
    smoothScrolling:    true,
    padding:            { top: 12, bottom: 12 },
    suggest:            { showKeywords: true },
    tabSize:            2,
  });

  // Update line count + analyze button on content change
  // Line the empty-editor hint up with where the code starts.
  const placeLineUp = () => {
    const ph = document.getElementById('editor-placeholder');
    if (ph) ph.style.left = `${monacoEditor.getLayoutInfo().contentLeft + 2}px`;
  };
  placeLineUp();
  monacoEditor.onDidLayoutChange(placeLineUp);

  monacoEditor.onDidChangeModelContent(() => {
    const lines = monacoEditor.getModel().getLineCount();
    lineCount.textContent = `${lines} line${lines !== 1 ? 's' : ''}`;
    updateAnalyzeBtn();
  });

  // Add CSS for Monaco line decorations
  const style = document.createElement('style');
  style.textContent = `
    .monaco-line-warning  { background: color-mix(in srgb, var(--warning-bg) 55%, transparent) !important; }
    .monaco-line-error    { background: color-mix(in srgb, var(--error-bg) 55%, transparent) !important; }
    .monaco-line-critical { background: color-mix(in srgb, var(--critical-bg) 55%, transparent) !important; }
    .monaco-glyph-warning::before  { content: '!'; color: var(--warning); font-size: 12px; font-weight: 800; padding-left: 4px; }
    .monaco-glyph-error::before    { content: '✕'; color: var(--error); font-size: 11px; font-weight: 700; padding-left: 3px; }
    .monaco-glyph-critical::before { content: '\\203C\\FE0E'; color: var(--critical); font-size: 12px; font-weight: 800; padding-left: 2px; }
  `;
  document.head.appendChild(style);

  // Ready!
  updateAnalyzeBtn();
});