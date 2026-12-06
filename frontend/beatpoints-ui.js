// ═══════════════════════════════════════════════
//  beatpoints-ui.js — Beat Points on the main page (index.html)
//    • After Analyze: a message when fixing issues on your own earned
//      points (app.js calls showBeatPointsEarned).
//    • Settings → Plan → Beat Points: the balance, today's progress, how
//      to earn, the rewards (Redeem), and recent activity.
//  The server does all the counting (backend/beatpoints.js).
//  Uses BACKEND_URL and cbToken from app.js.
// ═══════════════════════════════════════════════
(function () {
  if (typeof BACKEND_URL === 'undefined' || !cbToken) return;
  const $ = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const headers = (json) => {
    const h = { Authorization: `Bearer ${cbToken}` };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  };
  const when = (d) => new Date(d).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const ICONS = { risk_score: '📈', ai_fixes: '🔧', advanced_analysis: '🧠', pro: '⭐' };

  // ── After an analysis ────────────────────────
  // Why fixing did not earn points this time. Shown only when issues were
  // actually fixed, so a normal analysis stays quiet.
  const WHY = {
    fixes_shown: 'the corrected line was shown in your last analysis. Turn off Fix suggestions in Settings → Preferences, analyze, then fix the code',
    language: 'the language is different from your last analysis',
    different_code: 'less than half of the code is the same as in your last analysis',
    unchanged: 'your code has not changed since your last analysis, so fewer issues this time is not a fix',
    not_edited: 'the lines that were flagged have not been changed. Edit a flagged line to fix it, then analyze again',
  };
  let setupWarned = false;

  window.showBeatPointsEarned = function (bp) {
    if (!bp) return;
    let text = '', type = 'success';
    if (bp.earned > 0) {
      text = `+${bp.earned} Beat Points for fixing ${bp.fixed} issue${bp.fixed === 1 ? '' : 's'} on your own. ` +
             `You have ${bp.balance}.` + (bp.capped ? ` That's today's limit of ${bp.cap}.` : '');
    } else if (bp.reason === 'not_set_up') {
      if (setupWarned) return;
      setupWarned = true;
      text = 'Beat Points are not set up on the server yet, so no points can be earned.';
      type = 'warning';
    } else if (bp.fixed > 0 && bp.capped) {
      text = `You fixed ${bp.fixed} issue${bp.fixed === 1 ? '' : 's'} on your own. You've reached today's ${bp.cap} Beat Points; more tomorrow.`;
    } else if (bp.fixed > 0 && WHY[bp.reason]) {
      text = `No Beat Points this time: ${WHY[bp.reason]}.`;
      type = 'info';
    }
    if (!text) return;
    setTimeout(() => {
      if (window.toast) toast(text, type, { key: 'beat-points', duration: 7000, silent: true });
      if (typeof announce === 'function') announce(text);
    }, 1200);
    if (bp.earned > 0 && !$('set-pane-plan')?.hidden) loadBeatPoints();
  };

  // ── Settings → Plan → Beat Points ────────────
  let state = null;

  async function loadBeatPoints() {
    const group = $('set-bp-group');
    if (!group) return;
    try {
      const res = await fetch(`${BACKEND_URL}/beat-points`, { headers: headers() });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      state = data;
      render();
    } catch (e) {
      $('bp-balance').textContent = '—';
      $('bp-rewards').innerHTML = `<p class="cb-set__muted">${esc(e.message || 'Could not load your Beat Points.')}</p>`;
    }
  }
  window.loadBeatPoints = loadBeatPoints;

  function render() {
    const d = state;
    $('bp-balance').textContent = `${d.balance} point${d.balance === 1 ? '' : 's'}`;
    const pct = Math.min(100, Math.round((d.today / d.cap) * 100));
    $('bp-today-fill').style.width = `${pct}%`;
    $('bp-today').setAttribute('aria-valuenow', String(d.today));
    $('bp-today').setAttribute('aria-valuemax', String(d.cap));
    $('bp-today-text').textContent = `${d.today} of ${d.cap} earned today`;
    $('bp-how').textContent =
      `Fix flagged lines on your own, without the corrected line, then analyze again. Each fixed issue earns ` +
      `${d.points_per.warning} (! warning), ${d.points_per.error} (✕ error) or ${d.points_per.critical} (‼︎ critical) points, ` +
      `up to ${d.cap} a day. With Student Pro, turn off Fix suggestions in Preferences to earn.`;

    const active = Object.fromEntries((d.active || []).map(a => [a.reward, a.ends_at]));
    $('bp-rewards').innerHTML = d.rewards.map(r => {
      const on = active[r.key];
      const short = Math.max(0, r.cost - d.balance);
      const disabled = d.has_pro || short > 0;
      const note = d.has_pro ? 'Included in your plan'
        : on ? `On until ${when(on)}`
        : short ? `${short} more points needed` : `${r.hours} hours`;
      return `
        <div class="cb-bp-reward${on ? ' is-on' : ''}${r.key === 'pro' ? ' cb-bp-reward--pro' : ''}">
          <span class="cb-bp-reward__icon" aria-hidden="true">${ICONS[r.key] || '🎵'}</span>
          <div class="cb-bp-reward__text">
            <div class="cb-bp-reward__name">${esc(r.label)}</div>
            <div class="cb-set__muted">${esc(r.description)}</div>
            <div class="cb-bp-reward__note">${esc(note)}</div>
          </div>
          <button type="button" class="cb-btn ${disabled ? 'cb-btn--ghost' : 'cb-btn--primary'} cb-bp-reward__btn"
                  data-reward="${esc(r.key)}" ${disabled ? 'disabled' : ''}
                  aria-label="${esc(`${on ? 'Add 24 hours to' : 'Redeem'} ${r.label} for ${r.cost} Beat Points`)}">
            ${r.cost} pts${on ? ' · +24h' : ''}
          </button>
        </div>`;
    }).join('');

    $('bp-recent').innerHTML = (d.recent || []).map(x => `
      <li><span class="cb-bp-amount ${x.amount > 0 ? 'is-plus' : 'is-minus'}">${x.amount > 0 ? '+' : ''}${x.amount}</span>
        <span>${esc(x.note || '')}</span><span class="cb-set__muted">${esc(when(x.created_at))}</span></li>`).join('')
      || '<li class="cb-set__muted">Nothing yet. Fix some code on your own to earn your first points.</li>';
  }

  // Redeem a reward (asks first).
  $('bp-rewards')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-reward]');
    if (!btn || !state) return;
    const reward = state.rewards.find(r => r.key === btn.dataset.reward);
    if (!reward) return;
    if (!window.confirm(`Spend ${reward.cost} Beat Points on ${reward.label} for ${reward.hours} hours?`)) return;
    const msg = $('bp-msg');
    btn.disabled = true;
    try {
      const res = await fetch(`${BACKEND_URL}/beat-points/redeem`, {
        method: 'POST', headers: headers(true), body: JSON.stringify({ reward: reward.key })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      msg.textContent = data.message;
      msg.className = 'cb-bugreport-modal__msg cb-bugreport-modal__msg--success';
      if (window.toast) toast(data.message, 'success', { key: 'beat-points' });
      // The plan (and what Analyze shows) changes right away.
      if (window.loadPlanPane) await window.loadPlanPane();
      else await loadBeatPoints();
    } catch (err) {
      msg.textContent = err.message || 'Could not redeem the reward.';
      msg.className = 'cb-bugreport-modal__msg cb-bugreport-modal__msg--error';
      if (window.toast) toast('Could not redeem the reward.', 'error');
      btn.disabled = false;
    } finally {
      msg.hidden = false;
    }
  });
})();
