// ═══════════════════════════════════════════════
//  BUGBEAT — beatpoints.js
//  Beat Points: a reward for fixing code without the AI's corrected line.
//
//  Earning (checked by the server on every Analyze of a logged-in user):
//    The user analyzes code, fixes the flagged lines on their own, and
//    analyzes again. Each issue that is gone earns points by severity
//    (POINTS_PER), if the earlier analysis showed NO corrected line (Free,
//    or Fix suggestions turned off). Only issues on lines the user actually
//    edited count: re-analyzing unchanged code can report fewer issues by
//    itself (the AI's answer can vary), and that earns nothing. The two analyses must be the same
//    language, at most CHECK_WINDOW_HOURS apart, and share at least half
//    of their lines, so pasting unrelated code earns nothing. At most
//    DAILY_CAP points a day (Philippine date).
//
//  Spending: REWARDS unlock one Student Pro feature, or all of them, for
//    24 hours. planFor() in billing.js adds the active unlocks to the plan.
//
//  Tables (backend/migrations/beat-points.sql):
//    beat_points         the ledger (+ earned, − spent); balance = SUM
//    beat_point_unlocks  rewards bought and when they end
//    beat_point_checks   each user's last analysis, to spot self-fixes
// ═══════════════════════════════════════════════

import crypto from 'crypto';
import db from './db.js';
import { requireAuth } from './auth.js';

export const POINTS_PER = { warning: 1, error: 2, critical: 3 };
export const DAILY_CAP = 20;
const CHECK_WINDOW_HOURS = 2;
const MIN_SHARED = 0.5;

export const REWARDS = {
  risk_score:        { label: 'Defect-risk score',  cost: 50,  hours: 24, description: 'The ML defect-risk score on every analysis.' },
  ai_fixes:          { label: 'Corrected lines',    cost: 60,  hours: 24, description: 'The AI-generated corrected line for every issue.' },
  advanced_analysis: { label: 'Advanced analysis',  cost: 80,  hours: 24, description: 'The Student Pro analysis engine first.' },
  pro:               { label: 'Student Pro day pass', cost: 200, hours: 24, description: 'Every Student Pro feature, including more analyses, saved tracks and full history.' },
};

const phDate = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const missingTable = (err) => err && err.code === 'ER_NO_SUCH_TABLE';

// Short fingerprints of the code's non-blank lines (spacing ignored).
function lineHashes(code) {
  return [...new Set(String(code).split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map(l => crypto.createHash('sha1').update(l).digest('hex').slice(0, 10)))];
}

// The flagged lines of this analysis: { fingerprint: severity }.
function flaggedLines(code, lines) {
  const src = String(code).split('\n');
  const out = {};
  for (const l of lines || []) {
    if (!POINTS_PER[l.severity]) continue;
    const text = (src[(Number(l.line) || 0) - 1] || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const h = crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
    // Keep the most severe issue if one line is flagged twice.
    if (!out[h] || POINTS_PER[l.severity] > POINTS_PER[out[h]]) out[h] = l.severity;
  }
  return out;
}

function countIssues(lines) {
  const c = { warning: 0, error: 0, critical: 0 };
  for (const l of lines || []) if (c[l.severity] !== undefined) c[l.severity]++;
  return c;
}

export async function balanceOf(userId, conn = db) {
  const [[row]] = await conn.query('SELECT COALESCE(SUM(amount), 0) AS bal FROM beat_points WHERE user_id = ?', [userId]);
  return Number(row.bal) || 0;
}

async function earnedToday(userId) {
  const [[row]] = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS n FROM beat_points
      WHERE user_id = ? AND reason = 'self_fix' AND earned_on = ?`, [userId, phDate()]);
  return Number(row.n) || 0;
}

// Rewards running right now: { reward: ends_at }. Empty if the tables
// have not been created yet.
export async function activeUnlocks(userId) {
  try {
    const [rows] = await db.query(
      `SELECT reward, MAX(ends_at) AS ends_at FROM beat_point_unlocks
        WHERE user_id = ? AND ends_at > NOW() GROUP BY reward`, [userId]);
    const out = {};
    for (const r of rows) out[r.reward] = r.ends_at;
    return out;
  } catch (err) {
    if (missingTable(err)) return {};
    throw err;
  }
}

// Called by /analyze after the results are ready. Compares them with the
// user's previous analysis and awards points for issues fixed without the
// corrected line. Always records this analysis for the next comparison.
// Returns { earned, fixed, balance, today, cap, capped, reason } or null.
// reason says why nothing was earned (shown to the user only when they
// did fix something): 'first' (no analysis in the last two hours),
// 'fixes_shown' (the corrected line was shown last time), 'language',
// 'different_code' (less than half of the lines are the same),
// 'unchanged' (the code is exactly the same as last time),
// 'not_edited' (none of the flagged lines were changed),
// 'none_fixed', 'capped', or 'not_set_up' (migration not run).
export async function awardSelfFix(user, { code, language, lines, fixesShown }) {
  if (!user?.userId) return null;
  const userId = user.userId;
  const hashes = lineHashes(code);
  const now = countIssues(lines);
  const flagged = flaggedLines(code, lines);
  try {
    const [[prev]] = await db.query(
      `SELECT * FROM beat_point_checks
        WHERE user_id = ? AND created_at > NOW() - INTERVAL ? HOUR`, [userId, CHECK_WINDOW_HOURS]);

    let earned = 0, fixed = 0, points = 0, capped = false, reason = null;
    if (!prev) {
      reason = 'first';
    } else {
      // The last analysis: its lines and its flagged lines. Older records
      // hold only the list of lines.
      let before = [], flaggedBefore = null;
      try {
        const saved = JSON.parse(prev.line_hashes || '[]');
        if (Array.isArray(saved)) before = saved;
        else { before = saved.all || []; flaggedBefore = saved.flagged || {}; }
      } catch { before = []; }
      const set = new Set(before), nowSet = new Set(hashes);
      const shared = hashes.filter(h => set.has(h)).length;
      const sameCode = shared / Math.max(1, before.length, hashes.length) >= MIN_SHARED;
      const unchanged = before.length === hashes.length && shared === hashes.length;

      // Flagged lines the user has since edited or removed, by severity.
      const edited = { warning: 0, error: 0, critical: 0 };
      if (flaggedBefore) {
        for (const [h, sev] of Object.entries(flaggedBefore)) {
          if (!nowSet.has(h) && edited[sev] !== undefined) edited[sev]++;
        }
      }

      // An issue counts as fixed when it is gone AND its line was edited
      // (for older records without flagged lines: when the code changed).
      let gone = 0;
      for (const sev of Object.keys(POINTS_PER)) {
        const fewer = Math.max(0, (Number(prev[`${sev}_count`]) || 0) - now[sev]);
        gone += fewer;
        const count = flaggedBefore ? Math.min(fewer, edited[sev]) : (unchanged ? 0 : fewer);
        fixed += count;
        points += count * POINTS_PER[sev];
      }

      if (Number(prev.fixes_shown)) reason = 'fixes_shown';
      else if (prev.language !== language) reason = 'language';
      else if (!sameCode) reason = 'different_code';
      else if (unchanged) { reason = 'unchanged'; fixed = gone; }
      else if (points <= 0) { reason = gone > 0 ? 'not_edited' : 'none_fixed'; fixed = gone; }
      else {
        const room = Math.max(0, DAILY_CAP - await earnedToday(userId));
        earned = Math.min(points, room);
        capped = earned < points;
        if (earned > 0) {
          await db.query(
            `INSERT INTO beat_points (user_id, amount, reason, note, earned_on)
             VALUES (?, ?, 'self_fix', ?, ?)`,
            [userId, earned, `Fixed ${fixed} issue${fixed === 1 ? '' : 's'} on your own`, phDate()]);
        } else {
          reason = 'capped';
        }
      }
    }
    if (!earned) console.log(`[beat-points] user ${userId}: no points (${reason}; ${fixed} fewer issues)`);

    await db.query(
      `REPLACE INTO beat_point_checks
         (user_id, language, line_hashes, warning_count, error_count, critical_count, fixes_shown, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [userId, language, JSON.stringify({ all: hashes.slice(0, 2000), flagged }), now.warning, now.error, now.critical, fixesShown ? 1 : 0]);

    const today = await earnedToday(userId);
    return { earned, fixed, balance: await balanceOf(userId), today, cap: DAILY_CAP,
             capped: capped || today >= DAILY_CAP, reason };
  } catch (err) {
    if (missingTable(err)) {
      console.warn('[beat-points] tables missing: run backend/migrations/beat-points.sql');
      return { earned: 0, fixed: 0, reason: 'not_set_up' };
    }
    throw err;
  }
}

export function registerBeatPointRoutes(app, { planFor }) {
  // GET /beat-points — balance, today's progress, rewards, active unlocks
  // and the latest activity.
  app.get('/beat-points', requireAuth, async (req, res) => {
    try {
      const userId = req.user.userId;
      const [{ plan, isAdmin, subscription }, unlocks] = await Promise.all([planFor(req.user), activeUnlocks(userId)]);
      const [recent] = await db.query(
        `SELECT amount, reason, note, created_at FROM beat_points
          WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 15`, [userId]);
      res.json({
        balance: await balanceOf(userId),
        today: await earnedToday(userId),
        cap: DAILY_CAP,
        points_per: POINTS_PER,
        rewards: Object.entries(REWARDS).map(([key, r]) => ({ key, ...r })),
        active: Object.entries(unlocks).map(([reward, ends_at]) => ({ reward, ends_at })),
        // Admins and paying Pro users already have every reward.
        has_pro: isAdmin || (plan.code === 'pro' && subscription?.source !== 'beat_points'),
        recent,
      });
    } catch (err) {
      if (missingTable(err)) return res.status(503).json({ error: 'Beat Points are not set up yet.' });
      console.error('GET /beat-points error:', err.message);
      res.status(500).json({ error: 'Could not load your Beat Points.' });
    }
  });

  // POST /beat-points/redeem { reward } — spends points on a reward. Runs
  // in a transaction that locks the user's row, so two clicks at once
  // cannot spend the same points twice. Buying a reward that is still
  // running adds 24 hours to it.
  app.post('/beat-points/redeem', requireAuth, async (req, res) => {
    const key = String(req.body?.reward || '');
    const reward = REWARDS[key];
    if (!reward) return res.status(400).json({ error: 'Unknown reward.' });
    if (req.user.role === 'admin') return res.status(400).json({ error: 'Admins already have every Student Pro feature.' });
    const { plan, subscription } = await planFor(req.user).catch(() => ({ plan: {} }));
    if (plan.code === 'pro' && subscription?.source !== 'beat_points') {
      return res.status(400).json({ error: 'You already have Student Pro, so you have every reward.' });
    }

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.user.userId]);
      const balance = await balanceOf(req.user.userId, conn);
      if (balance < reward.cost) {
        await conn.rollback();
        return res.status(400).json({ error: `You need ${reward.cost - balance} more Beat Points for this.`, balance });
      }
      await conn.query(
        `INSERT INTO beat_points (user_id, amount, reason, note) VALUES (?, ?, 'redeem', ?)`,
        [req.user.userId, -reward.cost, `${reward.label} for ${reward.hours} hours`]);
      const [[running]] = await conn.query(
        `SELECT id, ends_at FROM beat_point_unlocks
          WHERE user_id = ? AND reward = ? AND ends_at > NOW() ORDER BY ends_at DESC LIMIT 1 FOR UPDATE`,
        [req.user.userId, key]);
      if (running) {
        await conn.query('UPDATE beat_point_unlocks SET ends_at = ends_at + INTERVAL ? HOUR WHERE id = ?', [reward.hours, running.id]);
      } else {
        await conn.query(
          `INSERT INTO beat_point_unlocks (user_id, reward, starts_at, ends_at)
           VALUES (?, ?, NOW(), NOW() + INTERVAL ? HOUR)`, [req.user.userId, key, reward.hours]);
      }
      await conn.commit();
      const unlocks = await activeUnlocks(req.user.userId);
      res.json({
        message: `${reward.label} is on until ${new Date(unlocks[key]).toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' })}.`,
        balance: await balanceOf(req.user.userId),
        ends_at: unlocks[key],
      });
    } catch (err) {
      try { await conn.rollback(); } catch {}
      if (missingTable(err)) return res.status(503).json({ error: 'Beat Points are not set up yet.' });
      console.error('POST /beat-points/redeem error:', err.message);
      res.status(500).json({ error: 'Could not redeem the reward. Your points were not spent.' });
    } finally {
      conn.release();
    }
  });
}

// Beat Point balances for a list of users (admin pages). {} if the table
// does not exist yet.
export async function balancesFor(userIds) {
  if (!userIds.length) return {};
  try {
    const [rows] = await db.query(
      `SELECT user_id, COALESCE(SUM(amount), 0) AS bal FROM beat_points
        WHERE user_id IN (?) GROUP BY user_id`, [userIds]);
    const out = {};
    for (const r of rows) out[r.user_id] = Number(r.bal) || 0;
    return out;
  } catch (err) {
    if (missingTable(err)) return {};
    throw err;
  }
}
