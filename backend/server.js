// ═══════════════════════════════════════════════
//  BUGBEAT — server.js
//  Endpoints:
//  POST /analyze      → Gemini code analysis
//  POST /complexity   → ML complexity analysis
//  POST /auth/signup  → Start sign-up: checks the email, emails a 6-digit code
//  POST /auth/signup/verify → Check the code and create the account
//  POST /auth/signup/resend → Email a new code
//  POST /auth/login   → Login + get JWT token
//  POST /auth/google  → Login/signup via Google
//  GET  /auth/me      → Get current user info
//  PUT  /admin/users/:id/ban → Ban or unban a user (admins only)
//  POST /auth/change-password → Change (or set) password while logged in
//  POST /auth/admin-invite/check  → Is an admin invite link still usable?
//  POST /auth/admin-invite/accept → Logged-in user accepts an admin invite
//  GET/POST /admin/invites, DELETE /admin/invites/:id → Manage invite links
//  POST /auth/forgot-password → Email a password reset link
//  POST /auth/reset-password  → Set a new password from a reset link
//  POST /history/save → Save analysis to DB
//  GET  /history      → Get user's analysis history
//  GET  /history/:id  → Recall full session
//  GET  /audio             → List the user's saved tracks (+ limits)
//  POST /audio             → Save a track (raw file body) to R2
//  GET  /audio/:id/file    → Download one of the user's tracks
//  DELETE /audio/:id       → Delete one of the user's tracks
//  GET  /notifications       → Get notifications
//  PATCH /notifications/:id/read → Mark as read
//  PATCH /notifications/read-all → Mark all as read
// ═══════════════════════════════════════════════

import express     from 'express';
import cors        from 'cors';
import dotenv       from 'dotenv';
import helmet        from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { OAuth2Client } from 'google-auth-library';
import crypto       from 'crypto';
import dns          from 'dns';
import db       from './db.js';
import { storageEnabled, putObject, getObject, deleteObjects, detectAudio } from './storage.js';
import { hashPassword, verifyPassword, generateToken, requireAuth, requireAdmin, validatePasswordStrength } from './auth.js';
import { registerBillingRoutes, planFor, optionalUser, checkAnalysisLimit, countAnalysis, aiFixesAllowed } from './billing.js';
import { registerBeatPointRoutes, awardSelfFix, balancesFor } from './beatpoints.js';

dotenv.config();

const app  = express();
const PORT = process.env.PORT || 3000;

// Google sign-in is optional — the rest of the app works fine without it,
// so this warns rather than exits like the JWT_SECRET check does. Without
// GOOGLE_CLIENT_ID set, /auth/google just responds 503 instead of the
// server refusing to start.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
if (!GOOGLE_CLIENT_ID) {
  console.warn('[auth] GOOGLE_CLIENT_ID is not set — /auth/google will be unavailable.');
}
// Locally this is the Python FastAPI service on your machine; once deployed,
// set ML_SERVICE_URL to wherever it actually lives (the Cloud Run URL) —
// otherwise the deployed backend will try to reach its own container on
// port 5000, where nothing is listening. ML_API_KEY must match the key set
// on the ML service; it is sent with every call.
const ML_SERVICE_URL = process.env.ML_SERVICE_URL || 'http://localhost:5000';
const ML_API_KEY     = process.env.ML_API_KEY || '';

// Render (and most hosts) sit their app behind a reverse proxy, which sets
// X-Forwarded-For to the real client IP. Without telling Express to trust
// that one hop, express-rate-limit can't tell who's making requests and
// throws on every single request (breaking EVERYTHING, not just rate
// limiting) as a safety check against IP spoofing. '1' = trust exactly one
// hop of proxy, which matches Render's setup; locally there's no proxy in
// front, so this has no effect on your own machine.
app.set('trust proxy', 1);

// Security headers (CSP is left to defaults off since the frontend is a
// separate static site on a different origin — this backend serves JSON only).
app.use(helmet());

// The app deals with source code snippets and JSON payloads, not large file
// uploads (audio uploads currently only send metadata) — 50mb was far more
// than anything legitimate needs and made a body-size DoS trivially cheap.
// The raw body is kept too (billing.js uses it to recognise a webhook
// delivery that arrives twice).
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// Every limiter counts per visitor. By default express-rate-limit uses
// req.ip, which on Render is the address of one of Render's own proxies,
// so the whole site could share a few counters: 10 logins from anyone
// would lock everyone out, and a handful of active users could reach the
// general limit together. visitorKey uses the visitor's real address
// instead (clientIp, further down; the same one the device list uses).
const visitorKey = (req) => ipKeyGenerator(clientIp(req));

// General API rate limit — generous enough for normal use, but stops
// trivial scripted abuse. Auth routes get a much stricter limit below
// since credential stuffing / signup spam is the higher-value target.
const generalLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(generalLimiter);

const authLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a while before trying again.' },
});

const allowedOrigins = [
  process.env.FRONTEND_URL,
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:3000',
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error(`CORS blocked: ${origin}`));
  }
}));

// ── Helper: call Gemini ────────────────────────
async function callGemini(apiKey, prompt, temperature = 0.1) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          responseMimeType: 'application/json',
          // Gemini 2.5 Flash spends an internal "thinking" budget by
          // default, even on tasks that don't need multi-step reasoning —
          // for a few seconds. Classifying each line's severity is exactly
          // that kind of task, so turning thinking off cuts a meaningful
          // chunk off every /analyze call.
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Gemini error (HTTP ${res.status})`);
  }
  const data    = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error('Gemini returned an empty response.');
  return rawText.replace(/```json|```/g, '').trim();
}

// ── Helper: call Claude (fallback for /analyze) ─
// Used only when Gemini fails (quota reached, outage, unusable reply), so
// Analyze keeps working. Needs ANTHROPIC_API_KEY; ANTHROPIC_MODEL picks the
// model (default: Claude Haiku, the fastest and cheapest). Returns the same
// kind of JSON text as callGemini(). No temperature is sent: newer Claude
// models reject that setting.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_MODEL   = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
if (!ANTHROPIC_API_KEY) {
  console.warn('[analyze] ANTHROPIC_API_KEY not set — Claude fallback disabled.');
}

async function callClaude(prompt) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-api-key':         ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 8192,
      system: 'You are a code analysis engine. Reply with one valid JSON object only: no markdown, no backticks, no extra text.',
      messages: [{ role: 'user', content: prompt }]
    })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Claude error (HTTP ${res.status})`);
  }
  const data    = await res.json();
  const rawText = (data?.content || [])
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('');
  if (!rawText) throw new Error('Claude returned an empty response.');
  if (data.stop_reason === 'max_tokens') throw new Error('Claude response was cut off (code too long).');
  // Keep just the JSON object, in case anything surrounds it.
  const text  = rawText.replace(/```json|```/g, '').trim();
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  return start >= 0 && end > start ? text.slice(start, end + 1) : text;
}

// ── Health check ───────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'BugBeat API' });
});

// ── POST /complexity ───────────────────────────
app.post('/complexity', async (req, res) => {
  const { code, lang = 'auto', use_codebert = true } = req.body;
  if (!code || !code.trim()) {
    return res.status(400).json({ error: 'Missing or empty "code" field.' });
  }
  // The defect-risk score is a Student Pro feature (admins have it too).
  try {
    const { plan } = await planFor(await optionalUser(req));
    if (!plan.risk_score) {
      return res.status(403).json({ error: 'The defect-risk score is part of Student Pro.', locked: true });
    }
  } catch (err) {
    console.error('/complexity plan check failed:', err.message);
    return res.status(500).json({ error: 'Could not check your plan.' });
  }
  try {
    const mlRes = await fetch(`${ML_SERVICE_URL}/complexity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(ML_API_KEY && { 'x-api-key': ML_API_KEY }) },
      body: JSON.stringify({ code, lang, use_codebert })
    });
    if (!mlRes.ok) {
      const err = await mlRes.json().catch(() => ({}));
      return res.status(502).json({ error: err.detail || 'ML service error.' });
    }
    const data = await mlRes.json();
    res.json(data);
  } catch(err) {
    console.error('ML service unreachable:', err.message);
    res.status(503).json({ error: 'ML service is not running. Start it with: python main.py' });
  }
});

// ── POST /analyze ──────────────────────────────
// Finds the errors in the submitted code, line by line, with suggested fixes.
app.post('/analyze', async (req, res) => {
  const { code, lang = 'auto' } = req.body;
  // Fix suggestions turned off in Settings: the corrected lines are not
  // sent at all, so fixing the code still earns Beat Points.
  const hideFixes = req.body.hide_fixes === true;
  if (!code?.trim()) return res.status(400).json({ error: 'Missing or empty "code" field.' });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey && !ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'Server misconfiguration: API key missing.' });
  }

  // Daily limit: per account when logged in, per IP address when not.
  const user = await optionalUser(req);
  const ip   = clientIp(req);
  let quota;
  try {
    quota = await checkAnalysisLimit(user, ip);
  } catch (err) {
    console.error('/analyze limit check failed:', err.message);
    return res.status(500).json({ error: 'Could not check your daily limit. Please try again.' });
  }
  if (!quota.allowed) {
    return res.status(429).json({
      error: `You've used today's ${quota.limit} analyses. They reset at midnight` +
             (quota.plan.code === 'free' ? (user ? ', or upgrade to Student Pro for more.' : '. Log in or upgrade to Student Pro for more.') : '.'),
      limit_reached: true, plan: quota.plan.code, used: quota.used, limit: quota.limit
    });
  }

  // The language picked in the app. Anything other than one of these is
  // treated as Auto-detect.
  const LANG_NAMES = {
    javascript: 'JavaScript', python: 'Python', typescript: 'TypeScript',
    java: 'Java', c: 'C', cpp: 'C++', kotlin: 'Kotlin', php: 'PHP'
  };
  const langName   = LANG_NAMES[lang] || null;          // null = Auto-detect
  const langLabel  = langName ? `${langName} ` : '';
  const totalLines = code.split('\n').length;
  // Each line is sent with its number so the analyzer cannot miscount,
  // for example by skipping blank lines and flagging the wrong line.
  const numberedCode = code.split('\n').map((l, i) => `${i + 1}| ${l}`).join('\n');

  // A picked language is strict: the code is checked only as that
  // language, and code written in another language is reported as
  // errors instead of being silently analyzed as whatever it looks like.
  // Only Auto-detect works out the language itself.
  const languageRule = langName
    ? `The user selected ${langName}. Treat the code strictly as ${langName} and check it only against ${langName} rules.
Do NOT guess or switch to another language. Mark EVERY line that is not valid ${langName} (for example, a line written in a different programming language) "critical", because the program cannot compile or run, with a message like "Not valid ${langName} syntax". In the suggestion, explain how to write it in ${langName}, or to choose the correct language.
Set "language" to "${lang}".`
    : `The user chose Auto-detect. First work out which programming language the code is written in, then analyze it as that language.
A program must be written in ONE language. If the code mixes programming languages (for example, a Java class, then Python functions, then C code), use the language of the first line that is not a comment, and mark EVERY line that is not valid in that language "critical", because the program cannot compile or run, with a message like "Mixed languages: this line is Python, not Java". In the suggestion, tell the user to analyze one language at a time.
These are NOT mixed languages: HTML in a PHP file, SQL, JSON or a regular expression inside a string, and comments.
Set "language" to one of: "javascript", "python", "typescript", "java", "c", "cpp", "kotlin", "php", or "other".`;

  const prompt = `You are a code analysis engine. Analyze every line of the following ${langLabel}code.

${languageRule}

Give EACH line one severity, using these definitions:
- "critical": the code will not compile or parse, or it will crash when it runs (syntax error, division by zero, null/undefined access, index out of bounds, buffer overflow).
- "error": the code runs but gives a wrong result (wrong operator, off-by-one, wrong condition, wrong variable, wrong formula), or it has a security hole such as SQL built from user input.
- "warning": a concrete problem that does not break this program yet but is clearly wrong, such as an unused variable or a value that is assigned and never read.
- "clean": everything else.

Rules:
1. Report each problem ONCE, on the line that has to be changed to fix it. Do NOT also flag the lines that call that code, the data that triggers it, or the line that prints the wrong result. Those lines stay "clean". (Lines written in a different language are the exception: mark each of them, as described above.)
2. Only report problems the code itself shows. Do not flag missing input validation, a parameter that "might" be null, or missing error handling, unless the code shows the problem can happen (for example, the result of find() is used without checking for undefined, or a 0 is passed to a division).
3. Do not flag style choices that are valid in this language: naming, formatting, brace style, optional semicolons, or a different but correct way of writing something.
4. If you are not sure that a line has a problem, mark it "clean".

For every line that is NOT clean, also give:
- "suggestion": one or two short, beginner-friendly sentences explaining how to fix it and why
- "fix": the corrected version of that line of code (keep the original indentation), or "" if the fix is not a one-line change
For clean lines, leave "message", "suggestion" and "fix" as "".

Return ONLY a valid JSON object. No markdown, no backticks, no explanation.

Format:
{
  "language": "python",
  "lines": [
    { "line": 1, "severity": "clean", "message": "", "suggestion": "", "fix": "" },
    { "line": 2, "severity": "warning", "message": "Unused variable: total is never read", "suggestion": "total is set but never used. Remove it, or use it where the sum is needed.", "fix": "" },
    { "line": 3, "severity": "error", "message": "Off-by-one: loop reads past the end of the array", "suggestion": "Arrays start at index 0, so the last index is length - 1. Use < instead of <=.", "fix": "for (let i = 0; i < items.length; i++) {" },
    { "line": 4, "severity": "critical", "message": "find() can return undefined, so user.name can crash", "suggestion": "find() returns undefined when nothing matches. Check user before reading its properties.", "fix": "if (user) console.log(user.name);" }
  ]
}

Severity: "clean" | "warning" | "error" | "critical"
MUST include every single line from 1 to ${totalLines}.

The code below is numbered. Each line starts with its line number and "| ". The number and "| " are not part of the code.
Use exactly these numbers for "line" (blank lines have numbers too), and never put the number or "| " in "fix".

${langLabel}Code:
\`\`\`
${numberedCode}
\`\`\``;

  // Free: Gemini first, Claude if it fails. Student Pro and admins: Claude
  // (the advanced analysis) first, Gemini if it fails. "engine" in the
  // reply says which one answered.
  const askEngine = async (engine) => {
    const text   = engine === 'gemini' ? await callGemini(apiKey, prompt, 0)   // 0: the most repeatable answer for the same code
                                       : await callClaude(prompt);
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.lines) || !parsed.lines.length) {
      throw new Error(`${engine === 'gemini' ? 'Gemini' : 'Claude'} returned no line data.`);
    }
    return parsed;
  };

  try {
    let parsed, engine;
    const order = quota.plan.advanced_analysis ? ['claude', 'gemini'] : ['gemini', 'claude'];
    for (const name of order.filter(n => (n === 'gemini' ? apiKey : ANTHROPIC_API_KEY))) {
      try {
        parsed = await askEngine(name);
        engine = name;
        break;
      } catch (err) {
        console.warn(`[analyze] ${name} failed: ${err.message}`);
      }
    }
    if (!parsed) throw new Error('Code analysis is unavailable right now. Please try again in a moment.');
    console.log(`[analyze] answered by ${engine} (${quota.plan.code})`);
    countAnalysis(user, ip);
    const lines = parsed.lines;
    const valid = new Set(['clean','warning','error','critical']);
    const text_ = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);
    // A picked language always comes back unchanged; for Auto-detect,
    // the language Gemini detected (or "other").
    const detected = String(parsed?.language || '').toLowerCase();
    const language = langName ? lang : (LANG_NAMES[detected] ? detected : 'other');
    // The corrected line is a Student Pro feature; Free keeps the hint.
    const fixesAllowed = aiFixesAllowed(quota.plan);
    const withFixes = fixesAllowed && !hideFixes;
    const out = lines.map(l => {
      const severity = valid.has(l.severity) ? l.severity : 'clean';
      const clean    = severity === 'clean';
      return {
        line:       typeof l.line === 'number' ? l.line : 0,
        severity,
        message:    text_(l.message, 500),
        // How to fix it (plain text) and the corrected line of code.
        suggestion: clean ? '' : text_(l.suggestion, 600),
        fix:        clean || !withFixes ? '' : text_(l.fix, 500).replace(/^\s*\d+\| ?/, '').replace(/\s+$/, '')
      };
    });
    // Beat Points for issues fixed since the last analysis without the
    // corrected line (beatpoints.js). Never blocks the results.
    const shown = withFixes && out.some(l => l.fix);
    const beatPoints = user
      ? await awardSelfFix(user, { code, language, lines: out, fixesShown: shown }).catch(err => {
          console.warn('[beat-points]', err.message);
          return null;
        })
      : null;
    res.json({
      language,
      engine,
      fixes_locked: !fixesAllowed,
      beat_points: beatPoints,
      lines: out
    });
  } catch (err) {
    console.error('/analyze error:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════
// AUTH ROUTES
// ══════════════════════════════════════════════

// ── Sign-up with email verification ────────────
// Sign-up happens in two steps so made-up emails never become accounts:
//   1. POST /auth/signup         checks the details and the email's domain,
//                                saves a pending sign-up, emails a 6-digit code
//   2. POST /auth/signup/verify  checks the code, then creates the account
// Pending sign-ups live in email_verifications (not users) until verified.
const SIGNUP_CODE_MINUTES      = 10;
const SIGNUP_CODE_MAX_ATTEMPTS = 5;    // wrong codes per sign-up (a new code doesn't reset it)
const SIGNUP_MAX_SENDS         = 5;    // codes emailed per sign-up (the first one included)
const SIGNUP_LOCK_MINUTES      = 15;   // verification is turned off this long after too many attempts
const SIGNUP_RESEND_SECONDS    = 60;
const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{3,20}$/;
const EMAIL_PATTERN    = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Common throwaway-inbox services. Not exhaustive: the emailed code is the
// real check; this just turns away the most obvious ones up front.
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.info', 'guerrillamail.net',
  'sharklasers.com', 'grr.la', '10minutemail.com', '10minutemail.net', 'tempmail.com',
  'temp-mail.org', 'temp-mail.io', 'tempmailo.com', 'tempr.email', 'yopmail.com',
  'yopmail.net', 'trashmail.com', 'getnada.com', 'nada.email', 'dispostable.com',
  'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com', 'mohmal.com',
  'emailondeck.com', 'moakt.com', 'spamgourmet.com', 'mailnesia.com', 'mytemp.email',
  '1secmail.com', '1secmail.org', '1secmail.net', 'burnermail.io', 'discard.email',
  'fakemail.net', 'mailcatch.com', 'inboxkitten.com', 'getairmail.com', 'mail.tm',
  'emailfake.com', 'tmpmail.org', 'tmpmail.net', 'minuteinbox.com', 'mailpoof.com'
]);

const dnsResolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });

// Can this email's domain receive mail at all? Rejects made-up domains
// (e.g. @asdfqwer.com). Returns { ok, reason }. If DNS itself is having
// trouble, lets the address through; the emailed code still has to arrive.
async function checkEmailDomain(email) {
  const domain = email.split('@').pop().toLowerCase();
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) {
    return { ok: false, reason: 'Temporary / disposable email addresses are not allowed. Please use your real email.' };
  }
  try {
    const records = await dnsResolver.resolveMx(domain);
    // A "null MX" (single record with an empty exchange) means "this domain
    // accepts no email".
    const usable = records.filter((r) => r.exchange && r.exchange !== '.');
    if (usable.length > 0) return { ok: true };
    return { ok: false, reason: `The email domain "${domain}" can't receive email. Please check the address.` };
  } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA' || err.code === 'NXDOMAIN') {
      return { ok: false, reason: `The email domain "${domain}" doesn't exist or can't receive email. Please check the address.` };
    }
    console.warn(`[auth] MX lookup for ${domain} failed (${err.code || err.message}); allowing sign-up to continue`);
    return { ok: true };
  }
}

function makeSignupCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// The code is stored hashed (with the email mixed in), never as-is.
function hashSignupCode(email, code) {
  return crypto.createHash('sha256').update(`${email.toLowerCase()}:${code}`).digest('hex');
}

// Too many wrong codes, or too many codes requested, turns verification off
// for the email (locked_until): no checking codes, no new codes and no
// starting the sign-up again with that email until the time is up.
function signupLockedReply(res, secondsLeft) {
  const left = Math.max(1, Number(secondsLeft) || SIGNUP_LOCK_MINUTES * 60);
  const minutes = Math.ceil(left / 60);
  return res.status(429).json({
    error: `Too many attempts. Verification for this email is turned off for ${minutes} more ` +
           `${minutes === 1 ? 'minute' : 'minutes'}. Please try again later.`,
    locked: true,
    retryAfter: left
  });
}

async function lockSignup(id) {
  await db.query(
    'UPDATE email_verifications SET locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE) WHERE id = ?',
    [SIGNUP_LOCK_MINUTES, id]
  );
}

// Stricter than authLimiter: every call sends an email.
const emailCodeLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification emails requested. Please wait a while before trying again.' },
});

// ── POST /auth/signup ──────────────────────────
// Step 1: validate, check the email, save a pending sign-up, email a code.
app.post('/auth/signup', emailCodeLimiter, async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const email    = String(req.body?.email || '').trim();
  const password = req.body?.password;
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'All fields are required.' });
  }

  // Restrict usernames to a safe character set so stored values can never
  // break out of HTML/JS when rendered elsewhere (e.g. the admin panel).
  // Letters, numbers, underscore, hyphen, period — 3 to 20 characters.
  if (!USERNAME_PATTERN.test(username)) {
    return res.status(400).json({
      error: 'Username must be 3-20 characters and can only contain letters, numbers, underscores, hyphens, and periods.'
    });
  }

  // Basic email format check + length cap (defense in depth, not a full RFC validator)
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const passwordCheck = validatePasswordStrength(password);
  if (!passwordCheck.valid) {
    return res.status(400).json({ error: passwordCheck.error });
  }

  if (!BREVO_API_KEY || !BREVO_SENDER_EMAIL) {
    return res.status(503).json({ error: 'Sign-up email verification is not set up on this server yet.' });
  }

  try {
    const [existing] = await db.query(
      'SELECT id FROM users WHERE email = ? OR username = ?',
      [email, username]
    );
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Email or username already in use.' });
    }

    const domainCheck = await checkEmailDomain(email);
    if (!domainCheck.ok) {
      return res.status(400).json({ error: domainCheck.reason });
    }

    // Starting again with the same email replaces the earlier pending sign-up,
    // but keeps its counts (so filling in the form again is not a way around
    // the limits) unless an earlier lock has already run out.
    const [prior] = await db.query(
      `SELECT id, attempts, send_count,
              (locked_until IS NOT NULL AND locked_until > NOW()) AS locked,
              (locked_until IS NOT NULL AND locked_until <= NOW()) AS lock_over,
              TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS lock_left
         FROM email_verifications WHERE email = ? LIMIT 1`,
      [email]
    );
    let attempts = 0, sends = 1;
    if (prior.length > 0 && !prior[0].lock_over) {
      if (prior[0].locked) return signupLockedReply(res, prior[0].lock_left);
      attempts = prior[0].attempts;
      sends    = prior[0].send_count + 1;
      if (sends > SIGNUP_MAX_SENDS) {
        await lockSignup(prior[0].id);
        return signupLockedReply(res, SIGNUP_LOCK_MINUTES * 60);
      }
    }

    const code = makeSignupCode();
    const hash = await hashPassword(password);
    await db.query('DELETE FROM email_verifications WHERE email = ?', [email]);
    await db.query(
      `INSERT INTO email_verifications (email, username, password_hash, code_hash, attempts, send_count, expires_at, last_sent_at)
       VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), NOW())`,
      [email, username, hash, hashSignupCode(email, code), attempts, sends, SIGNUP_CODE_MINUTES]
    );

    await sendSignupCodeEmail(email, username, code);

    res.status(202).json({
      verificationRequired: true,
      email,
      message: `We sent a 6-digit code to ${email}. Enter it below to finish creating your account.`
    });
  } catch (err) {
    const ref = errorRef(err);
    console.error('/auth/signup error:', ref, err.message);
    // Email problems (Brevo) and server/database problems get different
    // messages; the old one blamed the address for both.
    res.status(500).json({
      error: ref.startsWith('EMAIL_')
        ? "We couldn't send the verification email right now. Please try again in a few minutes."
        : 'Sign-up failed on the server. Please try again.',
      ref
    });
  }
});

// ── POST /auth/signup/verify ───────────────────
// Step 2: check the code and create the account.
app.post('/auth/signup/verify', authLimiter, async (req, res) => {
  const email = String(req.body?.email || '').trim();
  const code  = String(req.body?.code || '').replace(/\s+/g, '');
  if (!email || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Please enter the 6-digit code from the email.' });
  }

  try {
    const [rows] = await db.query(
      `SELECT id, email, username, password_hash, code_hash, attempts, (expires_at > NOW()) AS still_valid,
              (locked_until IS NOT NULL AND locked_until > NOW()) AS locked,
              TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS lock_left
         FROM email_verifications WHERE email = ? LIMIT 1`,
      [email]
    );
    if (rows.length === 0) {
      return res.status(400).json({ error: 'No sign-up is waiting for this email. Please fill in the form again.' });
    }
    const pending = rows[0];

    if (pending.locked) return signupLockedReply(res, pending.lock_left);
    if (pending.attempts >= SIGNUP_CODE_MAX_ATTEMPTS) {
      // An earlier lock has run out: a new code starts the tries again.
      return res.status(400).json({ error: 'Click "Resend code" to get a new code.', expired: true });
    }
    if (!pending.still_valid) {
      return res.status(400).json({ error: 'This code has expired. Click "Resend code" to get a new one.', expired: true });
    }

    const given = Buffer.from(hashSignupCode(email, code), 'hex');
    const saved = Buffer.from(pending.code_hash, 'hex');
    if (given.length !== saved.length || !crypto.timingSafeEqual(given, saved)) {
      await db.query('UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ?', [pending.id]);
      const left = SIGNUP_CODE_MAX_ATTEMPTS - pending.attempts - 1;
      if (left <= 0) {
        await lockSignup(pending.id);
        return signupLockedReply(res, SIGNUP_LOCK_MINUTES * 60);
      }
      return res.status(400).json({
        error: `That code is incorrect. ${left} ${left === 1 ? 'try' : 'tries'} left.`,
        triesLeft: left
      });
    }

    // Someone may have taken the username/email while this was pending.
    const [taken] = await db.query(
      'SELECT id FROM users WHERE email = ? OR username = ?',
      [pending.email, pending.username]
    );
    if (taken.length > 0) {
      await db.query('DELETE FROM email_verifications WHERE id = ?', [pending.id]);
      return res.status(409).json({ error: 'Email or username already in use. Please sign up again with a different one.' });
    }

    const [newUser] = await db.query(
      'INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
      [pending.username, pending.email, pending.password_hash, 'user']
    );
    await db.query('DELETE FROM email_verifications WHERE id = ?', [pending.id]);

    const token = generateToken({
      userId   : newUser.insertId,
      email    : pending.email,
      username : pending.username,
      role     : 'user'
    });

    const signupExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const [sessionRow] = await db.query(
      `INSERT INTO sessions (user_id, token, ip_address, device_info, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [newUser.insertId, token, clientIp(req), req.headers['user-agent'] || '', signupExpiry]
    );
    recordSessionLocation(sessionRow.insertId, clientIp(req));

    await db.query(
      `INSERT INTO notifications (user_id, message, type) VALUES (?, ?, ?)`,
      [newUser.insertId, 'Welcome to BugBeat! Submit your first code analysis to get started.', 'system']
    );

    res.status(201).json({
      message : 'Account created successfully!',
      token,
      user    : { id: newUser.insertId, username: pending.username, email: pending.email, role: 'user' }
    });
  } catch (err) {
    console.error('/auth/signup/verify error:', errorRef(err), err.message);
    res.status(500).json({ error: 'Could not verify the code. Please try again.', ref: errorRef(err) });
  }
});

// ── POST /auth/signup/resend ───────────────────
// Emails a new code for a pending sign-up (at most once a minute, and at
// most SIGNUP_MAX_SENDS codes per sign-up). Wrong codes keep counting
// across new codes. After a lock runs out, the counts start again.
app.post('/auth/signup/resend', emailCodeLimiter, async (req, res) => {
  const email = String(req.body?.email || '').trim();
  if (!email) {
    return res.status(400).json({ error: 'Missing email.' });
  }
  if (!BREVO_API_KEY || !BREVO_SENDER_EMAIL) {
    return res.status(503).json({ error: 'Sign-up email verification is not set up on this server yet.' });
  }

  try {
    const [rows] = await db.query(
      `SELECT id, username, send_count, TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS since_sent,
              (locked_until IS NOT NULL AND locked_until > NOW()) AS locked,
              (locked_until IS NOT NULL AND locked_until <= NOW()) AS lock_over,
              TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS lock_left
         FROM email_verifications WHERE email = ? LIMIT 1`,
      [email]
    );
    if (rows.length === 0) {
      return res.status(400).json({ error: 'No sign-up is waiting for this email. Please fill in the form again.' });
    }
    const pending = rows[0];
    if (pending.locked) return signupLockedReply(res, pending.lock_left);
    if (!pending.lock_over) {
      if (pending.send_count >= SIGNUP_MAX_SENDS) {
        await lockSignup(pending.id);
        return signupLockedReply(res, SIGNUP_LOCK_MINUTES * 60);
      }
      if (pending.since_sent < SIGNUP_RESEND_SECONDS) {
        const wait = SIGNUP_RESEND_SECONDS - pending.since_sent;
        return res.status(429).json({ error: `Please wait ${wait} seconds before requesting another code.`, retryAfter: wait });
      }
    }

    const code = makeSignupCode();
    if (pending.lock_over) {
      await db.query(
        `UPDATE email_verifications
            SET code_hash = ?, attempts = 0, send_count = 1, locked_until = NULL,
                expires_at = DATE_ADD(NOW(), INTERVAL ? MINUTE), last_sent_at = NOW()
          WHERE id = ?`,
        [hashSignupCode(email, code), SIGNUP_CODE_MINUTES, pending.id]
      );
    } else {
      await db.query(
        `UPDATE email_verifications
            SET code_hash = ?, send_count = send_count + 1,
                expires_at = DATE_ADD(NOW(), INTERVAL ? MINUTE), last_sent_at = NOW()
          WHERE id = ?`,
        [hashSignupCode(email, code), SIGNUP_CODE_MINUTES, pending.id]
      );
    }
    await sendSignupCodeEmail(email, pending.username, code);

    const sendsLeft = pending.lock_over ? SIGNUP_MAX_SENDS - 1 : SIGNUP_MAX_SENDS - pending.send_count - 1;
    res.json({
      message: `We sent a new code to ${email}.` +
               (sendsLeft > 0 ? '' : ' This is the last code you can request for now.'),
      sendsLeft
    });
  } catch (err) {
    console.error('/auth/signup/resend error:', errorRef(err), err.message);
    res.status(500).json({ error: 'Could not send a new code. Please try again.', ref: errorRef(err) });
  }
});

// ── POST /auth/login ───────────────────────────
// Failed logins per email address, whatever network they come from: slows
// down password guessing on one account. Successful logins don't count,
// so a user who types their password right is never affected.
const loginEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 254);
    return email ? `email:${email}` : visitorKey(req);
  },
  message: { error: 'Too many failed attempts for this account. Please wait 15 minutes, or reset your password.' },
});

// ── POST /auth/login ───────────────────────────
// Checks the email and password and starts a login session.
app.post('/auth/login', authLimiter, loginEmailLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }
  try {
    const [rows] = await db.query(
      'SELECT id, username, email, password_hash, role FROM users WHERE email = ?',
      [email]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = rows[0];

    // Accounts created via Google sign-in have no password_hash — bcrypt
    // can't compare against null, so catch this before calling it and give
    // a clearer message than a generic failure.
    if (!user.password_hash) {
      return res.status(401).json({ error: 'This account uses Google sign-in. Please continue with Google instead.' });
    }

    const match = await verifyPassword(password, user.password_hash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const banned = await banMessage(user.id);
    if (banned) return res.status(403).json({ error: banned });

    // Generate token
    const token = generateToken({
      userId   : user.id,
      email    : user.email,
      username : user.username,
      role     : user.role
    });

    // Save session
    const loginExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const [sessionRow] = await db.query(
      `INSERT INTO sessions (user_id, token, ip_address, device_info, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        user.id,
        token,
        clientIp(req),
        req.headers['user-agent'] || '',
        loginExpiry
      ]
    );
    recordSessionLocation(sessionRow.insertId, clientIp(req));

    // Update last_login
    await db.query(
      'UPDATE users SET last_login = NOW() WHERE id = ?',
      [user.id]
    );

    res.json({
      message : 'Login successful!',
      token,
      user    : { id: user.id, username: user.username, email: user.email, role: user.role }
    });

  } catch (err) {
    console.error('/auth/login error:', errorRef(err), err.message);
    res.status(500).json({ error: 'Login failed. Please try again.', ref: errorRef(err) });
  }
});

// ── Banned accounts ────────────────────────────
// users.banned_at / users.ban_reason (see the migration). Returns the ban
// message for a banned user, or null. Quietly allows everyone if the
// columns haven't been added yet, so login keeps working before the
// migration runs. (Checked on every login, so it starts working as soon
// as the columns exist, without a restart.)
async function banMessage(userId) {
  try {
    const [[row]] = await db.query('SELECT banned_at, ban_reason FROM users WHERE id = ? LIMIT 1', [userId]);
    if (!row?.banned_at) return null;
    return 'This account has been banned' + (row.ban_reason ? ` (reason: ${row.ban_reason})` : '') +
           '. Contact the BugBeat team if you think this is a mistake.';
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') return null;
    throw err;
  }
}

// ── POST /auth/google ───────────────────────────
// Accepts the ID token Google's Identity Services library hands the
// frontend after a successful "Continue with Google" flow. Verifies it
// with Google (signature, expiry, audience === our client ID — this is
// what actually proves the token wasn't forged), then either links it to
// an existing password-based account with the same email, or creates a
// new Google-only account (password_hash left NULL). Either way it issues
// the same kind of session/JWT as regular login, so nothing downstream
// needs to know which path a user came in through.
app.post('/auth/google', authLimiter, async (req, res) => {
  if (!googleClient) {
    return res.status(503).json({ error: 'Google sign-in is not configured on this server.' });
  }

  const { credential } = req.body;
  if (!credential) {
    return res.status(400).json({ error: 'Missing Google credential.' });
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID
    });
    payload = ticket.getPayload();
  } catch (err) {
    console.error('/auth/google verify error:', err.message);
    return res.status(401).json({ error: 'Invalid Google credential.' });
  }

  if (!payload?.email) {
    return res.status(400).json({ error: 'Your Google account has no email to sign in with.' });
  }
  if (payload.email_verified === false) {
    return res.status(403).json({ error: 'Your Google email address is not verified.' });
  }

  const googleId = payload.sub;
  const email    = payload.email;

  try {
    let [rows] = await db.query(
      'SELECT id, username, email, role, password_hash FROM users WHERE google_id = ? LIMIT 1',
      [googleId]
    );

    let user;
    if (rows.length > 0) {
      user = rows[0];
    } else {
      [rows] = await db.query(
        'SELECT id, username, email, role, password_hash FROM users WHERE email = ? LIMIT 1',
        [email]
      );

      if (rows.length > 0) {
        // Existing password-based account, same email — link it rather
        // than creating a duplicate.
        user = rows[0];
        await db.query('UPDATE users SET google_id = ? WHERE id = ?', [googleId, user.id]);
      } else {
        // First time this email has signed in at all. Derive a username
        // from the email's local part, sanitized to the same rules
        // /auth/signup enforces, with a numeric suffix if it collides.
        const rawBase = email.split('@')[0].replace(/[^a-zA-Z0-9_.-]/g, '');
        const base    = (rawBase.slice(0, 17) || 'user').padEnd(3, '0');
        let username  = base;
        for (let attempt = 1; attempt <= 10; attempt++) {
          const [existing] = await db.query('SELECT id FROM users WHERE username = ?', [username]);
          if (existing.length === 0) break;
          const suffix = `_${attempt}`;
          username = `${base.slice(0, 20 - suffix.length)}${suffix}`;
        }

        const [newUser] = await db.query(
          'INSERT INTO users (username, email, password_hash, role, google_id) VALUES (?, ?, NULL, ?, ?)',
          [username, email, 'user', googleId]
        );
        user = { id: newUser.insertId, username, email, role: 'user' };

        await db.query(
          `INSERT INTO notifications (user_id, message, type) VALUES (?, ?, ?)`,
          [user.id, 'Welcome to BugBeat! Submit your first code analysis to get started.', 'system']
        );
      }
    }

    const banned = await banMessage(user.id);
    if (banned) return res.status(403).json({ error: banned });

    const token = generateToken({
      userId   : user.id,
      email    : user.email,
      username : user.username,
      role     : user.role
    });

    const expiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const [sessionRow] = await db.query(
      `INSERT INTO sessions (user_id, token, ip_address, device_info, expires_at) VALUES (?, ?, ?, ?, ?)`,
      [user.id, token, clientIp(req), req.headers['user-agent'] || '', expiry]
    );
    recordSessionLocation(sessionRow.insertId, clientIp(req));

    await db.query('UPDATE users SET last_login = NOW() WHERE id = ?', [user.id]);

    res.json({
      message: 'Login successful!',
      token,
      user: { id: user.id, username: user.username, email: user.email, role: user.role }
    });

  } catch (err) {
    console.error('/auth/google error:', errorRef(err), err.message);
    res.status(500).json({ error: 'Google sign-in failed. Please try again.', ref: errorRef(err) });
  }
});

// ── GET /auth/me ───────────────────────────────
// Also returns the nickname (users.nickname) when that column exists, and
// whether the account is linked to Google — both shown in Settings.
app.get('/auth/me', requireAuth, async (req, res) => {
  const base = 'id, username, email, role, created_at, last_login, ' +
               '(password_hash IS NOT NULL) AS has_password, (google_id IS NOT NULL) AS has_google';
  try {
    // Newest columns first; older databases may not have them yet.
    let rows;
    for (const extra of [', nickname, nickname_changed_at', ', nickname', '']) {
      try {
        [rows] = await db.query(`SELECT ${base}${extra} FROM users WHERE id = ?`, [req.user.userId]);
        break;
      } catch (err) {
        if (err.code !== 'ER_BAD_FIELD_ERROR' || extra === '') throw err;
      }
    }
    if (rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const user = {
      ...rows[0],
      has_password: !!rows[0].has_password,
      has_google: !!rows[0].has_google,
      nickname: rows[0].nickname ?? null,
      // When the nickname can be changed again (null = now). See NICKNAME_COOLDOWN_DAYS.
      nickname_next_change_at: nextNicknameChange(rows[0].nickname_changed_at)
    };
    delete user.nickname_changed_at;
    res.json({ user });
  } catch (err) {
    console.error('/auth/me error:', err.message);
    res.status(500).json({ error: 'Could not fetch user info.' });
  }
});

// ── PATCH /auth/profile ────────────────────────
// Settings → Profile. Currently only the nickname: the name shown in the
// app instead of the username. Empty clears it. It can be changed once
// every NICKNAME_COOLDOWN_DAYS (users.nickname_changed_at); setting one
// for the first time is always allowed, and saving the same name again
// doesn't count as a change.
const NICKNAME_MAX = 30;
const NICKNAME_COOLDOWN_DAYS = 7;

function nextNicknameChange(changedAt) {
  if (!changedAt) return null;
  const next = new Date(new Date(changedAt).getTime() + NICKNAME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
  return next > new Date() ? next.toISOString() : null;
}

app.patch('/auth/profile', requireAuth, async (req, res) => {
  const raw = req.body?.nickname;
  if (raw !== null && raw !== undefined && typeof raw !== 'string') {
    return res.status(400).json({ error: 'Invalid nickname.' });
  }
  const nickname = String(raw || '').replace(/\s+/g, ' ').trim();
  if (nickname.length > NICKNAME_MAX) {
    return res.status(400).json({ error: `Your nickname can be at most ${NICKNAME_MAX} characters.` });
  }
  if (/[<>]/.test(nickname)) {
    return res.status(400).json({ error: 'Your nickname cannot contain < or >.' });
  }
  try {
    const [rows] = await db.query(
      'SELECT nickname, nickname_changed_at FROM users WHERE id = ? LIMIT 1', [req.user.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    const current = rows[0];

    if ((current.nickname || '') === nickname) {
      return res.json({
        nickname: nickname || null,
        nickname_next_change_at: nextNicknameChange(current.nickname_changed_at),
        message: 'That\'s already your nickname.'
      });
    }

    const next = nextNicknameChange(current.nickname_changed_at);
    if (next) {
      const when = new Date(next).toLocaleString('en-PH', {
        timeZone: 'Asia/Manila', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit'
      });
      // 400, not 429: the frontend treats some statuses specially.
      return res.status(400).json({
        error: `You can change your nickname once a week. You can change it again on ${when}.`,
        nickname_next_change_at: next
      });
    }

    await db.query(
      'UPDATE users SET nickname = ?, nickname_changed_at = NOW() WHERE id = ?',
      [nickname || null, req.user.userId]
    );
    res.json({
      nickname: nickname || null,
      nickname_next_change_at: nextNicknameChange(new Date()),
      message: nickname ? 'Nickname saved.' : 'Nickname removed. Your username will be shown instead.'
    });
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      console.error('/auth/profile: users.nickname / nickname_changed_at column is missing — run the migration');
      return res.status(503).json({ error: 'Nicknames aren\'t available yet. Please try again later.' });
    }
    console.error('/auth/profile error:', err.message);
    res.status(500).json({ error: 'Could not save your profile. Please try again.' });
  }
});

// ══════════════════════════════════════════════
// SIGNED-IN DEVICES (Settings → Security → Devices)
// ══════════════════════════════════════════════
// Each login is a row in `sessions` (with the browser's user-agent and IP).
// Two optional columns add to that:
//   location     "Cebu City, Philippines", looked up once at login from the
//                IP via ip-api.com (free for non-commercial use, 45 lookups
//                a minute, no key). Only the IP address is sent.
//   last_active  updated by requireAuth (auth.js), at most every 5 minutes.
// Run once:  ALTER TABLE sessions ADD COLUMN location VARCHAR(120) NULL,
//                                 ADD COLUMN last_active DATETIME NULL;
// Without them the list still works, just without location / activity.
const GEO_API_URL = process.env.GEO_API_URL || 'http://ip-api.com/json';
const geoCache = new Map();   // ip -> { location, at }

function isPrivateIp(ip) {
  return !ip || ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.') ||
    ip.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80');
}

async function lookupLocation(rawIp) {
  const ip = String(rawIp || '').replace(/^::ffff:/, '');
  if (isPrivateIp(ip)) return 'Local network';
  const hit = geoCache.get(ip);
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) return hit.location;
  const res = await fetch(
    `${GEO_API_URL}/${encodeURIComponent(ip)}?fields=status,city,regionName,country`,
    { signal: AbortSignal.timeout(4000) }
  );
  if (!res.ok) return null;
  const data = await res.json();
  if (data.status !== 'success') return null;
  const place = data.city || data.regionName;
  const location = [place, data.country].filter(Boolean).join(', ').slice(0, 120) || null;
  if (location) {
    if (geoCache.size > 1000) geoCache.clear();
    geoCache.set(ip, { location, at: Date.now() });
  }
  return location;
}

// The visitor's own IP address, for the device list. On Render, req.ip is
// the address of one of Render's own proxies (a private 10.x address), so
// every login looked like "Local network". The real address is in the
// CF-Connecting-IP / True-Client-IP header set by the CDN in front of
// Render, or failing that the first public address in X-Forwarded-For.
// Used for the device list and to count requests per visitor in the
// rate limiters.
function clientIp(req) {
  const clean = v => String(v || '').trim().replace(/^::ffff:/, '');
  for (const h of ['cf-connecting-ip', 'true-client-ip']) {
    const ip = clean(req.headers[h]);
    if (ip && !isPrivateIp(ip)) return ip;
  }
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(clean).filter(Boolean);
  const firstPublic = chain.find(ip => !isPrivateIp(ip));
  return firstPublic || clean(req.ip);
}

// Fire and forget: login never waits for (or fails because of) this.
function recordSessionLocation(sessionId, ip) {
  if (!sessionId) return;
  lookupLocation(ip)
    .then(location => location &&
      db.query('UPDATE sessions SET location = ? WHERE id = ?', [location, sessionId]))
    .catch(err => {
      if (err.code !== 'ER_BAD_FIELD_ERROR') console.warn('[sessions] location lookup failed:', err.message);
    });
}

// "Chrome on Windows", "Safari on iPhone"… from the user-agent.
function describeDevice(ua) {
  ua = String(ua || '');
  const browser =
    /Edg\//.test(ua) ? 'Edge' :
    /OPR\/|Opera/.test(ua) ? 'Opera' :
    /SamsungBrowser/.test(ua) ? 'Samsung Internet' :
    /Firefox|FxiOS/.test(ua) ? 'Firefox' :
    /Chrome|CriOS/.test(ua) ? 'Chrome' :
    /Safari/.test(ua) ? 'Safari' : 'Browser';
  const os =
    /iPhone/.test(ua) ? 'iPhone' :
    /iPad/.test(ua) ? 'iPad' :
    /Android/.test(ua) ? 'Android' :
    /Windows/.test(ua) ? 'Windows' :
    /Mac OS X|Macintosh/.test(ua) ? 'Mac' :
    /CrOS/.test(ua) ? 'ChromeOS' :
    /Linux/.test(ua) ? 'Linux' : '';
  const type = /iPhone|Android.*Mobile|Mobile/.test(ua) ? 'phone'
    : /iPad|Android|Tablet/.test(ua) ? 'tablet' : 'computer';
  return { name: os ? `${browser} on ${os}` : browser, type };
}

// ── GET /auth/sessions ─────────────────────────
// This account's signed-in devices. Never returns tokens or IP addresses.
app.get('/auth/sessions', requireAuth, async (req, res) => {
  const token = req.headers['authorization']?.split(' ')[1] || '';
  try {
    // SELECT * so it works whichever optional columns (created_at,
    // location, last_active) this database has.
    const [rows] = await db.query(
      'SELECT * FROM sessions WHERE user_id = ? AND expires_at > NOW()', [req.user.userId]
    );
    const sessions = rows.map(r => {
      const device = describeDevice(r.device_info);
      return {
        id:          r.id,
        device:      device.name,
        type:        device.type,
        location:    r.location || null,
        signed_in:   r.created_at || null,
        last_active: r.last_active || r.created_at || null,
        current:     r.token === token
      };
    }).sort((a, b) => (b.current - a.current) ||
      (new Date(b.last_active || 0) - new Date(a.last_active || 0)) || (b.id - a.id));
    res.json({ sessions });
  } catch (err) {
    console.error('/auth/sessions error:', err.message);
    res.status(500).json({ error: 'Could not load your devices. Please try again.' });
  }
});

// ── DELETE /auth/sessions/:id ──────────────────
// Logs out one other device. (This device logs out with the normal Logout.)
app.delete('/auth/sessions/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid device.' });
  const token = req.headers['authorization']?.split(' ')[1] || '';
  try {
    const [[row]] = await db.query(
      'SELECT token FROM sessions WHERE id = ? AND user_id = ? LIMIT 1', [id, req.user.userId]
    );
    if (!row) return res.status(404).json({ error: 'That device is already logged out.' });
    if (row.token === token) {
      return res.status(400).json({ error: 'This is the device you are using. Use Logout to sign out here.' });
    }
    await db.query('DELETE FROM sessions WHERE id = ? AND user_id = ?', [id, req.user.userId]);
    res.json({ message: 'Logged out that device.' });
  } catch (err) {
    console.error('/auth/sessions/:id error:', err.message);
    res.status(500).json({ error: 'Could not log out that device. Please try again.' });
  }
});

// ── POST /auth/logout-others ───────────────────
// Settings → Security. Signs out every other browser/device; keeps this one.
app.post('/auth/logout-others', requireAuth, async (req, res) => {
  try {
    const token = req.headers['authorization']?.split(' ')[1] || '';
    const [result] = await db.query(
      'DELETE FROM sessions WHERE user_id = ? AND token <> ?', [req.user.userId, token]
    );
    const n = result.affectedRows || 0;
    res.json({
      count: n,
      message: n
        ? `Logged out ${n} other device${n === 1 ? '' : 's'}.`
        : 'You weren\'t logged in anywhere else.'
    });
  } catch (err) {
    console.error('/auth/logout-others error:', err.message);
    res.status(500).json({ error: 'Could not log out your other devices. Please try again.' });
  }
});

// ── DELETE /auth/account ───────────────────────
// Settings → Security → Delete account. The user types their username to
// confirm, plus their password if the account has one. Deletes the same
// way an admin deleting a user does (sessions, saved tracks, then the
// user; the rest of their data goes with the user row).
app.delete('/auth/account', requireAuth, authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  try {
    const [rows] = await db.query(
      'SELECT id, username, role, password_hash FROM users WHERE id = ? LIMIT 1', [req.user.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    const user = rows[0];

    if (String(username || '').trim() !== user.username) {
      return res.status(400).json({ error: 'The username you typed doesn\'t match your account.' });
    }
    if (user.password_hash) {
      // 400, not 401: the frontend treats 401 as "your session is over".
      if (typeof password !== 'string' || !(await verifyPassword(password, user.password_hash))) {
        return res.status(400).json({ error: 'Your password is incorrect.' });
      }
    }
    if (user.role === 'admin') {
      const [[{ admins }]] = await db.query("SELECT COUNT(*) AS admins FROM users WHERE role = 'admin'");
      if (admins <= 1) {
        return res.status(400).json({ error: 'You are the only admin. Make someone else an admin before deleting your account.' });
      }
    }

    await db.query('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    const [tracks] = await db.query(
      'SELECT storage_key FROM audio_uploads WHERE user_id = ? AND storage_key IS NOT NULL', [user.id]
    );
    await db.query('DELETE FROM audio_uploads WHERE user_id = ?', [user.id]);
    await db.query('DELETE FROM users WHERE id = ?', [user.id]);
    if (storageEnabled && tracks.length) {
      deleteObjects(tracks.map(t => t.storage_key))
        .catch(err => console.error('[storage] could not delete a removed account\'s tracks:', err.message));
    }
    res.json({ message: 'Your account has been deleted.' });
  } catch (err) {
    console.error('/auth/account delete error:', err.code || '', err.message);
    res.status(500).json({ error: 'Could not delete your account. Please try again.' });
  }
});

// ── POST /auth/logout ──────────────────────────
app.post('/auth/logout', requireAuth, async (req, res) => {
  try {
    const token = req.headers['authorization']?.split(' ')[1];
    if (token) {
      await db.query('DELETE FROM sessions WHERE token = ?', [token]);
    }
    res.json({ success: true, message: 'Logged out successfully.' });
  } catch (err) {
    console.error('/auth/logout error:', err.message);
    res.status(500).json({ error: 'Logout failed.' });
  }
});

// ══════════════════════════════════════════════
// PASSWORD ROUTES
// ══════════════════════════════════════════════

// ── POST /auth/change-password ─────────────────
// Logged-in user changes their password. Accounts created through Google
// sign-in have no password yet: for those, currentPassword is not needed
// and this sets their first password (they can then also log in with
// email + password). Logs the account out everywhere except this session.
app.post('/auth/change-password', requireAuth, authLimiter, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};

  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    return res.status(400).json({ error: strength.error });
  }

  try {
    const [rows] = await db.query(
      'SELECT password_hash FROM users WHERE id = ? LIMIT 1',
      [req.user.userId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const currentHash = rows[0].password_hash;

    if (currentHash) {
      if (typeof currentPassword !== 'string' || currentPassword === '') {
        return res.status(400).json({ error: 'Please enter your current password.' });
      }
      // 400, not 401: the frontend treats 401 as "your session is over".
      if (!(await verifyPassword(currentPassword, currentHash))) {
        return res.status(400).json({ error: 'Your current password is incorrect.' });
      }
      if (await verifyPassword(newPassword, currentHash)) {
        return res.status(400).json({ error: 'Your new password must be different from your current one.' });
      }
    }

    const newHash = await hashPassword(newPassword);
    await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, req.user.userId]);

    // Sign out other devices; keep the session that made this change.
    const token = req.headers['authorization'].split(' ')[1];
    await db.query('DELETE FROM sessions WHERE user_id = ? AND token <> ?', [req.user.userId, token]);

    res.json({
      message: currentHash
        ? 'Password changed. Other devices have been logged out.'
        : 'Password set. You can now also log in with your email and password.'
    });
  } catch (err) {
    console.error('/auth/change-password error:', err.message);
    res.status(500).json({ error: 'Could not change your password. Please try again.' });
  }
});

// ── Password reset by email ────────────────────
// Emails go through Brevo's HTTP API. Render's free tier blocks outbound
// SMTP ports (25/465/587), so nodemailer + Gmail SMTP can't work there;
// an HTTPS API does.
//   BREVO_API_KEY      - Brevo → SMTP & API → API keys
//   BREVO_SENDER_EMAIL - a sender address verified in Brevo
//   FRONTEND_URL       - where reset-password.html lives (also used by CORS)
const BREVO_API_KEY      = process.env.BREVO_API_KEY || '';
const BREVO_SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL || '';
const APP_URL            = (process.env.FRONTEND_URL || 'http://localhost:5500').replace(/\/+$/, '');
const RESET_LINK_MINUTES = 30;
if (!BREVO_API_KEY || !BREVO_SENDER_EMAIL) {
  console.warn('[auth] BREVO_API_KEY / BREVO_SENDER_EMAIL not set — password reset emails are disabled.');
}

// Only the SHA-256 of a reset token is stored, so a leaked database
// doesn't hand out working reset links.
function hashResetToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// A short, safe reason code sent back with a 500 (e.g. ER_NO_SUCH_TABLE,
// ECONNRESET, EMAIL_401), so a failure can be diagnosed from the browser
// even without the server logs. Only the code — never the error text,
// SQL or any values.
function errorRef(err) {
  const brevo = /^Brevo responded (\d{3})/.exec(err?.message || '');
  if (brevo) return `EMAIL_${brevo[1]}`;
  const code = String(err?.code || err?.name || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
  return code || 'UNKNOWN';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function sendBrevoEmail({ to, subject, text, html }) {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': BREVO_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify({
      sender: { name: 'BugBeat', email: BREVO_SENDER_EMAIL },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html
    })
  });
  if (!response.ok) {
    throw new Error(`Brevo responded ${response.status}: ${await response.text()}`);
  }
}

async function sendSignupCodeEmail(toEmail, username, code) {
  const name = escapeHtml(username || 'there');
  await sendBrevoEmail({
    to: toEmail,
    subject: `${code} is your BugBeat verification code`,
    text:
      `Hi ${username || 'there'},\n\n` +
      `Your BugBeat verification code is: ${code}\n\n` +
      `Enter it on the sign-up page to finish creating your account. It expires in ${SIGNUP_CODE_MINUTES} minutes.\n\n` +
      `If you didn't try to sign up for BugBeat, you can ignore this email.\n\n— BugBeat`,
    html:
      `<p>Hi ${name},</p>` +
      `<p>Your BugBeat verification code is:</p>` +
      `<p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:12px 0">${code}</p>` +
      `<p>Enter it on the sign-up page to finish creating your account. It expires in ${SIGNUP_CODE_MINUTES} minutes.</p>` +
      `<p style="font-size:13px;color:#666">If you didn't try to sign up for BugBeat, you can ignore this email.</p>`
  });
}

async function sendPasswordResetEmail(toEmail, username, link) {
  const name = escapeHtml(username || 'there');
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': BREVO_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify({
      sender: { name: 'BugBeat', email: BREVO_SENDER_EMAIL },
      to: [{ email: toEmail }],
      subject: 'Reset your BugBeat password',
      textContent:
        `Hi ${username || 'there'},\n\n` +
        `Someone asked to reset the password for your BugBeat account. ` +
        `Open this link to choose a new password (it works once and expires in ${RESET_LINK_MINUTES} minutes):\n\n` +
        `${link}\n\n` +
        `If you didn't ask for this, you can ignore this email. Your password won't change.\n\n— BugBeat`,
      htmlContent:
        `<p>Hi ${name},</p>` +
        `<p>Someone asked to reset the password for your BugBeat account. ` +
        `Click the button below to choose a new password. The link works once and expires in ${RESET_LINK_MINUTES} minutes.</p>` +
        `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#1de4a8;color:#0d0d0d;` +
        `text-decoration:none;border-radius:6px;font-weight:600">Reset password</a></p>` +
        `<p style="font-size:13px;color:#666">Or paste this link into your browser:<br>${escapeHtml(link)}</p>` +
        `<p style="font-size:13px;color:#666">If you didn't ask for this, you can ignore this email. Your password won't change.</p>`
    })
  });
  if (!response.ok) {
    throw new Error(`Brevo responded ${response.status}: ${await response.text()}`);
  }
}

// Stricter than authLimiter: every request can send an email.
const forgotPasswordLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many reset requests. Please wait a while before trying again.' },
});

// ── POST /auth/forgot-password ─────────────────
// Always answers with the same message, whether or not the email has an
// account, so this can't be used to find out which emails are registered.
// The reply is sent before the lookup/email work so the response time
// doesn't give that away either.
app.post('/auth/forgot-password', forgotPasswordLimiter, async (req, res) => {
  if (!BREVO_API_KEY || !BREVO_SENDER_EMAIL) {
    return res.status(503).json({ error: 'Password reset by email is not set up on this server yet.' });
  }

  const email = String(req.body?.email || '').trim();
  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  res.json({
    message: "If an account uses that email, we've sent it a link to reset the password. " +
             'Check your inbox (and spam folder). The link expires in ' + RESET_LINK_MINUTES + ' minutes.'
  });

  try {
    const [users] = await db.query('SELECT id, username, email FROM users WHERE email = ? LIMIT 1', [email]);
    if (users.length === 0) return;
    const user = users[0];

    // One working link at a time: requesting a new one cancels older ones.
    await db.query('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL', [user.id]);

    const token = crypto.randomBytes(32).toString('hex');
    await db.query(
      'INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))',
      [user.id, hashResetToken(token), RESET_LINK_MINUTES]
    );

    const link = `${APP_URL}/reset-password.html?token=${token}`;
    await sendPasswordResetEmail(user.email, user.username, link);
    console.log(`[auth] password reset email sent for user ${user.id}`);
  } catch (err) {
    console.error('/auth/forgot-password error:', err.message);
  }
});

// ── POST /auth/reset-password ──────────────────
// Sets a new password from a reset link's token. The token works once,
// and every session for the account is logged out afterwards.
app.post('/auth/reset-password', authLimiter, async (req, res) => {
  const { token, newPassword } = req.body || {};
  const INVALID_LINK = 'This reset link is invalid or has expired. Please request a new one.';

  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    return res.status(400).json({ error: INVALID_LINK });
  }
  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    return res.status(400).json({ error: strength.error });
  }

  try {
    const [rows] = await db.query(
      `SELECT pr.id, pr.user_id
         FROM password_resets pr
         JOIN users u ON u.id = pr.user_id
        WHERE pr.token_hash = ? AND pr.used_at IS NULL AND pr.expires_at > NOW()
        LIMIT 1`,
      [hashResetToken(token)]
    );
    if (rows.length === 0) {
      return res.status(400).json({ error: INVALID_LINK });
    }
    const { id: resetId, user_id: userId } = rows[0];

    // Claim the token first, so the same link can't be used twice even if
    // two requests arrive at once.
    const [claim] = await db.query(
      'UPDATE password_resets SET used_at = NOW() WHERE id = ? AND used_at IS NULL',
      [resetId]
    );
    if (claim.affectedRows === 0) {
      return res.status(400).json({ error: INVALID_LINK });
    }

    const newHash = await hashPassword(newPassword);
    await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
    await db.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
    await db.query('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL', [userId]);

    res.json({ message: 'Your password has been reset. You can now log in with your new password.' });
  } catch (err) {
    console.error('/auth/reset-password error:', err.message);
    res.status(500).json({ error: 'Could not reset your password. Please try again.' });
  }
});

// ══════════════════════════════════════════════
// HISTORY ROUTES
// ══════════════════════════════════════════════

// ── POST /history/save ─────────────────────────
// The issues table's text columns may be shorter than what Gemini writes
// (e.g. VARCHAR(255) for description/suggestion). Inserting a longer value
// fails with "Data too long", which used to lose every issue of that
// analysis. Read the real column sizes once and cut values to fit.
let issueColumnLimits = null;
async function getIssueColumnLimits() {
  if (issueColumnLimits) return issueColumnLimits;
  const limits = {};
  try {
    const [cols] = await db.query(
      `SELECT COLUMN_NAME AS name, CHARACTER_MAXIMUM_LENGTH AS len
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'issues'`
    );
    for (const c of cols) {
      // TEXT columns report 65535 *bytes*; up to 4 bytes per character in
      // utf8mb4, so stay well under that.
      const len = Number(c.len) || 0;
      limits[c.name] = len >= 65535 ? 10000 : len;
    }
  } catch (err) {
    console.warn('[history] could not read issues column sizes:', err.message);
  }
  issueColumnLimits = limits;
  return limits;
}

function fitText(value, max) {
  const text = String(value ?? '');
  if (!max || text.length <= max) return text;
  return max > 1 ? text.slice(0, max - 1) + '…' : text.slice(0, max);
}

app.post('/history/save', requireAuth, async (req, res) => {
  const {
    code_snippet, language = 'auto', total_lines = 0,
    clean_count = 0, warning_count = 0, error_count = 0,
    critical_count = 0, fusion_score = 0, risk_level = 'low',
    issues = [], beat_grid = []
  } = req.body;

  const issues_found = warning_count + error_count + critical_count;

  // The DB's risk_level column only accepts lowercase values ('low',
  // 'medium', 'high', 'critical') — normalize here so any caller that
  // sends a different case (or something invalid) can't break the INSERT.
  const VALID_RISK_LEVELS = new Set(['low', 'medium', 'high', 'critical']);
  const normalizedRiskLevel = VALID_RISK_LEVELS.has(String(risk_level).toLowerCase())
    ? String(risk_level).toLowerCase()
    : 'low';

  // Everything below is saved as one unit (a transaction): if any step
  // fails, nothing is kept. Before, a failure while saving the issues left
  // the summary behind with an empty issue list ("No issues recorded").
  let conn;
  try {
    const limits = await getIssueColumnLimits();
    conn = await db.getConnection();
    await conn.beginTransaction();

    // Step 1: Save to ANALYSES
    const [result] = await conn.query(
      `INSERT INTO analyses
       (user_id, language, total_lines, issues_found,
        clean_count, warning_count, error_count, critical_count,
        fusion_score, risk_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user.userId, language, total_lines, issues_found,
        clean_count, warning_count, error_count, critical_count,
        fusion_score, normalizedRiskLevel
      ]
    );

    const analysisId = result.insertId;

    // Step 2: Save to CODE_SNAPSHOTS
    if (code_snippet) {
      await conn.query(
        `INSERT INTO code_snapshots (analysis_id, submitted_code, language, total_lines)
         VALUES (?, ?, ?, ?)`,
        [analysisId, code_snippet, language, total_lines]
      );
    }

    // Step 3: Save to ISSUES (text cut to fit the columns, see above).
    // Corrected lines are kept only for plans that include them.
    const keepFixes = aiFixesAllowed((await planFor(req.user)).plan);
    const kept = issues.filter(i => i && i.severity !== 'clean');
    if (kept.length > 0) {
      const cap = (name) => Math.min(limits[name] || 1000, 1000);
      const base = i => [
        analysisId,
        Number(i.line_number ?? i.line) || 0,
        i.severity,
        fitText(i.message || i.description, cap('description')),
        fitText(i.code_snippet, cap('code_snippet'))
      ];
      const optional = (value, name) => fitText(value, cap(name)) || null;

      if ('suggestion' in limits || 'fix_code' in limits || !Object.keys(limits).length) {
        try {
          // With the fix suggestion and corrected line (issues.suggestion
          // and issues.fix_code columns).
          await conn.query(
            `INSERT INTO issues
              (analysis_id, line_number, severity, description, code_snippet, suggestion, fix_code)
             VALUES ?`,
            [kept.map(i => [...base(i),
              optional(i.suggestion, 'suggestion'),
              keepFixes ? optional(i.fix || i.fix_code, 'fix_code') : null])]
          );
        } catch (err) {
          if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
          console.warn('[history] issues.suggestion/fix_code columns missing — saving without fix suggestions');
          await conn.query(
            `INSERT INTO issues (analysis_id, line_number, severity, description, code_snippet) VALUES ?`,
            [kept.map(base)]
          );
        }
      } else {
        // Those columns haven't been added to this database yet.
        await conn.query(
          `INSERT INTO issues (analysis_id, line_number, severity, description, code_snippet) VALUES ?`,
          [kept.map(base)]
        );
      }
    }

    // Step 4: Save to BEAT_GRID
    if (beat_grid.length > 0) {
      const beatValues = beat_grid.map((cell, index) => [
        analysisId,
        cell.line_number || cell.line || index + 1,
        cell.severity    || 'clean',
        cell.beat_position !== undefined ? cell.beat_position : index
      ]);

      await conn.query(
        `INSERT INTO beat_grid
          (analysis_id, line_number, severity, beat_position)
         VALUES ?`,
        [beatValues]
      );
    }

    // Step 5: Save notification
    await conn.query(
      `INSERT INTO notifications (user_id, message, type) VALUES (?, ?, ?)`,
      [
        req.user.userId,
        `Analysis complete — ${issues_found} issues found. Risk level: ${normalizedRiskLevel}.`,
        'analysis'
      ]
    );

    await conn.commit();

    res.json({
      success     : true,
      analysis_id : analysisId,
      message     : 'Analysis saved to history.'
    });

  } catch (err) {
    if (conn) { try { await conn.rollback(); } catch (e) { /* already failed */ } }
    // Log the database's own error code too, so the Render log says
    // exactly which column/value was refused.
    console.error('/history/save error:', err.code || '', err.sqlMessage || err.message);
    res.status(500).json({ error: 'Could not save analysis.' });
  } finally {
    if (conn) conn.release();
  }
});

// ── GET /history ───────────────────────────────
app.get('/history', requireAuth, async (req, res) => {
  try {
    // Free shows the latest 20 sessions; Student Pro all of them.
    const { plan } = await planFor(req.user);
    const historyLimit = plan.history_limit ?? 500;
    const [rows] = await db.query(
      `SELECT id, language, total_lines, issues_found,
              clean_count, warning_count, error_count, critical_count,
              fusion_score, risk_level, created_at
       FROM analyses
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
      [req.user.userId, historyLimit]
    );
    res.json({ history: rows, limit: plan.history_limit });
  } catch (err) {
    console.error('/history error:', err.message);
    res.status(500).json({ error: 'Could not fetch history.' });
  }
});

// ── GET /history/:id — recall full session ─────
app.get('/history/:id', requireAuth, async (req, res) => {
  const analysisId = req.params.id;
  const userId     = req.user.userId;

  try {
    // Get analysis summary
    const [analyses] = await db.query(
      'SELECT * FROM analyses WHERE id = ? AND user_id = ?',
      [analysisId, userId]
    );

    if (analyses.length === 0) {
      return res.status(404).json({ error: 'Analysis not found.' });
    }

    // Get code snapshot
    const [snapshots] = await db.query(
      `SELECT submitted_code, language, total_lines
       FROM code_snapshots
       WHERE analysis_id = ?`,
      [analysisId]
    );

    // Get issues (with fix suggestions when those columns exist)
    let issues;
    try {
      [issues] = await db.query(
        `SELECT line_number, severity, description, code_snippet, suggestion, fix_code
         FROM issues
         WHERE analysis_id = ?
         ORDER BY line_number ASC`,
        [analysisId]
      );
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      [issues] = await db.query(
        `SELECT line_number, severity, description, code_snippet
         FROM issues
         WHERE analysis_id = ?
         ORDER BY line_number ASC`,
        [analysisId]
      );
    }

    // Get beat grid
    const [beatGrid] = await db.query(
      `SELECT line_number, severity, beat_position
       FROM beat_grid
       WHERE analysis_id = ?
       ORDER BY beat_position ASC`,
      [analysisId]
    );

    // Corrected lines are shown only on plans that include them.
    const withFixes = aiFixesAllowed((await planFor(req.user)).plan);
    if (!withFixes) issues = issues.map(i => ({ ...i, fix_code: null }));

    return res.status(200).json({
      success      : true,
      analysis     : analyses[0],
      code         : snapshots[0]?.submitted_code || '',
      issues       : issues,
      beat_grid    : beatGrid,
      fixes_locked : !withFixes
    });

  } catch (err) {
    console.error('/history/:id error:', err.message);
    res.status(500).json({ error: 'Could not recall session.' });
  }
});

// ══════════════════════════════════════════════
// MUSIC PREFERENCES ROUTES
// ══════════════════════════════════════════════

// ── POST /music-preferences/save ──────────────
app.post('/music-preferences/save', requireAuth, async (req, res) => {
  const { search_query, style_name, bpm = 120, scale, oscillator_type, drum_pattern } = req.body;
  if (!search_query || !style_name) {
    return res.status(400).json({ error: 'search_query and style_name are required.' });
  }
  try {
    await db.query(
      `INSERT INTO music_preferences
        (user_id, search_query, style_name, bpm, scale, oscillator_type, drum_pattern)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user.userId,
        search_query,
        style_name,
        bpm,
        scale           || null,
        oscillator_type || null,
        drum_pattern    ? JSON.stringify(drum_pattern) : null
      ]
    );
    res.json({ message: 'Music preference saved.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not save music preference.' });
  }
});

// ── GET /music-preferences ─────────────────────
app.get('/music-preferences', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, search_query, style_name, bpm, scale, oscillator_type, drum_pattern, used_at
       FROM music_preferences
       WHERE user_id = ?
       ORDER BY used_at DESC LIMIT 10`,
      [req.user.userId]
    );
    res.json({
      preferences: rows.map(p => ({
        ...p,
        drum_pattern: p.drum_pattern ? JSON.parse(p.drum_pattern) : null
      }))
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch music preferences.' });
  }
});

// ══════════════════════════════════════════════
// AUDIO ROUTES — saved tracks ("My tracks")
// ══════════════════════════════════════════════
// Uploaded backing tracks are stored in Cloudflare R2 (storage.js); the
// audio_uploads table keeps one row per track (owner, display name, type,
// size, R2 key). The file goes through this server both ways, so the
// bucket stays private and every read/delete is checked against the
// logged-in user. Limits: AUDIO_MAX_BYTES per track, AUDIO_MAX_FILES per
// user (keeps the whole app well inside R2's 10 GB free storage).
const AUDIO_MAX_BYTES = 50 * 1024 * 1024;
const AUDIO_MAX_FILES = 5;

const audioUploadLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many uploads. Please wait a few minutes and try again.' }
});

// "C:\\music\\my song.mp3" -> "my song.mp3"; no control characters, max 120.
function cleanTrackName(raw) {
  let name = '';
  try { name = decodeURIComponent(String(raw || '')); } catch { name = String(raw || ''); }
  name = name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (name || 'Untitled track').slice(0, 120);
}

function trackJson(row) {
  return { id: row.id, name: row.file_name, type: row.file_type, size: row.file_size, uploaded_at: row.uploaded_at };
}

// ── GET /audio ─────────────────────────────────
app.get('/audio', requireAuth, async (req, res) => {
  let maxFiles = AUDIO_MAX_FILES;
  try { maxFiles = Math.min(AUDIO_MAX_FILES, (await planFor(req.user)).plan.track_limit); } catch {}
  const limits = { enabled: storageEnabled, max_files: maxFiles, max_bytes: AUDIO_MAX_BYTES };
  if (!storageEnabled) return res.json({ ...limits, tracks: [] });
  try {
    const [rows] = await db.query(
      `SELECT id, file_name, file_type, file_size, uploaded_at
         FROM audio_uploads
        WHERE user_id = ? AND storage_key IS NOT NULL
        ORDER BY uploaded_at DESC, id DESC`,
      [req.user.userId]
    );
    res.json({ ...limits, tracks: rows.map(trackJson) });
  } catch (err) {
    console.error('GET /audio error:', errorRef(err), err.message);
    res.status(500).json({ error: 'Could not load your saved tracks.', ref: errorRef(err) });
  }
});

// ── POST /audio ────────────────────────────────
// Body: the raw audio file. Header X-File-Name: the original file name
// (URI-encoded). The real format is detected from the file's bytes.
app.post('/audio',
  requireAuth,
  audioUploadLimiter,
  express.raw({ type: () => true, limit: AUDIO_MAX_BYTES }),
  async (req, res) => {
    if (!storageEnabled) {
      return res.status(503).json({ error: 'Saving tracks is not set up on this server yet.' });
    }
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return res.status(400).json({ error: 'No audio file was received.' });
    }
    const format = detectAudio(body);
    if (!format) {
      return res.status(400).json({ error: 'That file is not a supported audio format (MP3, WAV, OGG, FLAC, M4A, AAC or WebM).' });
    }
    const name = cleanTrackName(req.get('X-File-Name'));

    try {
      const [[{ count }]] = await db.query(
        'SELECT COUNT(*) AS count FROM audio_uploads WHERE user_id = ? AND storage_key IS NOT NULL',
        [req.user.userId]
      );
      // Free keeps 1 saved track, Student Pro 5.
      const { plan } = await planFor(req.user);
      const maxFiles = Math.min(AUDIO_MAX_FILES, plan.track_limit);
      if (count >= maxFiles) {
        const more = plan.code === 'free' ? ' Student Pro keeps up to 5.' : '';
        return res.status(409).json({ error: `You already have ${count} saved track${count === 1 ? '' : 's'} (your plan keeps ${maxFiles}). Delete one to save a new one.${more}`, limit: true });
      }

      const key = `audio/${req.user.userId}/${crypto.randomUUID()}${format.ext}`;
      await putObject(key, body, format.mime);
      try {
        const [result] = await db.query(
          `INSERT INTO audio_uploads (user_id, file_name, file_type, file_size, storage_key)
           VALUES (?, ?, ?, ?, ?)`,
          [req.user.userId, name, format.mime, body.length, key]
        );
        res.status(201).json({
          message: 'Saved to My tracks.',
          track: { id: result.insertId, name, type: format.mime, size: body.length, uploaded_at: new Date() }
        });
      } catch (err) {
        // Don't leave an orphaned file in R2 if the row couldn't be saved.
        deleteObjects([key]).catch(() => {});
        throw err;
      }
    } catch (err) {
      console.error('POST /audio error:', errorRef(err), err.message);
      res.status(500).json({ error: 'Could not save the track. Please try again.', ref: errorRef(err) });
    }
  }
);

// Too-large uploads are rejected by express.raw before the handler runs.
app.use('/audio', (err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: `That file is too big to save (max ${AUDIO_MAX_BYTES / 1024 / 1024} MB).` });
  }
  next(err);
});

async function findOwnTrack(req) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const [rows] = await db.query(
    `SELECT id, file_name, file_type, file_size, storage_key
       FROM audio_uploads
      WHERE id = ? AND user_id = ? AND storage_key IS NOT NULL
      LIMIT 1`,
    [id, req.user.userId]
  );
  return rows[0] || null;
}

// ── GET /audio/:id/file ────────────────────────
// Streams the saved file back (only to its owner).
app.get('/audio/:id/file', requireAuth, async (req, res) => {
  if (!storageEnabled) return res.status(503).json({ error: 'Saved tracks are not available right now.' });
  try {
    const track = await findOwnTrack(req);
    if (!track) return res.status(404).json({ error: 'That track was not found.' });
    const obj = await getObject(track.storage_key);
    res.set({
      'Content-Type': track.file_type || obj.contentType || 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
      ...(obj.contentLength ? { 'Content-Length': String(obj.contentLength) } : {})
    });
    obj.body.on('error', (err) => {
      console.error('GET /audio/:id/file stream error:', err.message);
      res.destroy(err);
    });
    obj.body.pipe(res);
  } catch (err) {
    const missing = err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404;
    console.error('GET /audio/:id/file error:', errorRef(err), err.message);
    if (res.headersSent) return res.destroy(err);
    res.status(missing ? 404 : 500).json({
      error: missing ? 'That track file is missing.' : 'Could not load the track. Please try again.',
      ref: errorRef(err)
    });
  }
});

// ── DELETE /audio/:id ──────────────────────────
app.delete('/audio/:id', requireAuth, async (req, res) => {
  if (!storageEnabled) return res.status(503).json({ error: 'Saved tracks are not available right now.' });
  try {
    const track = await findOwnTrack(req);
    if (!track) return res.status(404).json({ error: 'That track was not found.' });
    await deleteObjects([track.storage_key]);
    await db.query('DELETE FROM audio_uploads WHERE id = ?', [track.id]);
    res.json({ message: 'Track deleted.' });
  } catch (err) {
    console.error('DELETE /audio/:id error:', errorRef(err), err.message);
    res.status(500).json({ error: 'Could not delete the track. Please try again.', ref: errorRef(err) });
  }
});

// ══════════════════════════════════════════════

// ── POST /audio/upload ─────────────────────────
app.post('/audio/upload', requireAuth, async (req, res) => {
  const { file_name, file_type, file_size } = req.body;
  if (!file_name || !file_type || !file_size) {
    return res.status(400).json({ error: 'file_name, file_type and file_size are required.' });
  }
  try {
    await db.query(
      `INSERT INTO audio_uploads (user_id, file_name, file_type, file_size)
       VALUES (?, ?, ?, ?)`,
      [req.user.userId, file_name, file_type, file_size]
    );
    return res.status(200).json({ success: true, message: 'Audio upload saved.' });
  } catch (err) {
    console.error('/audio/upload error:', err.message);
    return res.status(500).json({ error: 'Failed to save audio upload.' });
  }
});

// ── GET /audio ─────────────────────────────────
app.get('/audio', requireAuth, async (req, res) => {
  try {
    const [uploads] = await db.query(
      `SELECT id, file_name, file_type, file_size, uploaded_at
       FROM audio_uploads
       WHERE user_id = ?
       ORDER BY uploaded_at DESC`,
      [req.user.userId]
    );
    return res.status(200).json({ success: true, uploads });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch uploads.' });
  }
});

// ══════════════════════════════════════════════
// NOTIFICATION ROUTES
// ══════════════════════════════════════════════

// ── GET /notifications ─────────────────────────
// ?limit=N (1-100, default 20): the bell dropdown uses the default; the
// "All notifications" view asks for more.
// analysis_id: for "Analysis complete" notifications, the analysis it's
// about, so the viewer can open it in History. The notification is
// written right after its analysis in POST /history/save, so it's the
// user's latest analysis saved at or just before the notification (the
// 1-minute window keeps it from pointing at an older one if that
// analysis is ever removed).
app.get('/notifications', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  try {
    const [notifications] = await db.query(
      `SELECT n.id, n.message, n.type, n.is_read, n.created_at,
              CASE WHEN n.type = 'analysis' THEN (
                SELECT a.id FROM analyses a
                WHERE a.user_id = n.user_id
                  AND a.created_at <= n.created_at
                  AND a.created_at >= n.created_at - INTERVAL 1 MINUTE
                ORDER BY a.created_at DESC, a.id DESC
                LIMIT 1
              ) END AS analysis_id
       FROM notifications n
       WHERE n.user_id = ?
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT ?`,
      [req.user.userId, limit]
    );
    return res.status(200).json({ success: true, notifications });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch notifications.' });
  }
});

// ── PATCH /notifications/read-all ─────────────
// NOTE: this must come BEFORE /notifications/:id/read
app.patch('/notifications/read-all', requireAuth, async (req, res) => {
  try {
    await db.query(
      'UPDATE notifications SET is_read = 1 WHERE user_id = ?',
      [req.user.userId]
    );
    return res.status(200).json({ success: true, message: 'All notifications marked as read.' });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update notifications.' });
  }
});

// ── PATCH /notifications/:id/read ─────────────
app.patch('/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    await db.query(
      'UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.userId]
    );
    return res.status(200).json({ success: true, message: 'Notification marked as read.' });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update notification.' });
  }
});

// ══════════════════════════════════════════════
// CODE EXECUTION (paiza.io guest runner) — powers the Output/console panel
// ══════════════════════════════════════════════
// Judge0 CE (the original plan) dropped its free daily-quota tier and is
// now pay-per-use-only on RapidAPI, which requires a credit card on file.
// paiza.io's public "guest" API key needs no signup/card and is free —
// tradeoffs: ~2s execution cap, and it's a best-effort community
// service with no uptime guarantee.
const PAIZA_API_URL = process.env.PAIZA_API_URL || 'https://api.paiza.io';
const PAIZA_API_KEY = process.env.PAIZA_API_KEY || 'guest';

// Maps the frontend's lang-select values to paiza.io language ids.
// 'auto' has no fixed runtime, so it is left out and the frontend blocks
// Run before it ever reaches here.
const PAIZA_LANGUAGE_IDS = {
  javascript: 'javascript',
  python:     'python3',
  typescript: 'typescript',
  java:       'java',
  c:          'c',
  cpp:        'cpp',
  kotlin:     'kotlin',
  php:        'php',
};

// paiza.io's guest key has no documented quota, but this still gets its
// own limiter on top of requireAuth to keep our app from hammering a
// shared free community resource.
const executeLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  // 15 runs per 15 minutes on Free, 40 on Student Pro (runs after requireAuth).
  limit: async (req) => {
    try { return (await planFor(req.user)).plan.runs_per_15min; } catch { return 15; }
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many run requests. Please wait a while before trying again.' },
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── POST /execute ───────────────────────────────
// Runs the user's code through paiza.io and returns the output.
app.post('/execute', requireAuth, executeLimiter, async (req, res) => {
  let   code  = String(req.body?.code  || '');
  const lang  = String(req.body?.lang  || '');
  const stdin = String(req.body?.stdin || '');
  const paizaLang = PAIZA_LANGUAGE_IDS[lang];

  if (!code.trim()) {
    return res.status(400).json({ error: 'Nothing to run — write some code first.' });
  }
  if (code.length > 20000) {
    return res.status(400).json({ error: 'Code is too long to run (max 20,000 characters).' });
  }
  if (!paizaLang) {
    return res.status(400).json({ error: 'Pick a specific language (not Auto-detect) before running.' });
  }

  // PHP only runs what comes after an opening <?php tag; without one it
  // just prints the code back. Add it when the student left it out.
  if (lang === 'php' && !/<\?(php|=)/i.test(code)) code = `<?php\n${code}`;

  try {
    const createRes = await fetch(`${PAIZA_API_URL}/runners/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        source_code: code,
        language:    paizaLang,
        input:       stdin,
        api_key:     PAIZA_API_KEY,
      }),
    });

    if (!createRes.ok) {
      console.error('/execute paiza create error:', createRes.status, await createRes.text().catch(() => ''));
      return res.status(502).json({ error: 'Could not reach the code execution service. Please try again.' });
    }

    const created = await createRes.json();
    if (!created?.id) {
      return res.status(502).json({ error: 'Code execution service did not accept the submission. Please try again.' });
    }

    // paiza.io's run is async — poll get_details until status flips to
    // "completed". Running takes at most ~2s, but compiling can take
    // several seconds more (Kotlin especially), so wait up to ~20s.
    let result = null;
    for (let i = 0; i < 25; i++) {
      await sleep(800);
      const detailsRes = await fetch(
        `${PAIZA_API_URL}/runners/get_details?id=${encodeURIComponent(created.id)}&api_key=${PAIZA_API_KEY}`
      );
      if (!detailsRes.ok) continue;
      const details = await detailsRes.json();
      if (details?.status === 'completed') { result = details; break; }
    }

    if (!result) {
      return res.status(504).json({ error: 'Code execution timed out. Please try again.' });
    }

    res.json({
      status:        result.result === 'success'  ? 'Accepted'
                    : result.result === 'timeout'  ? 'Time Limit Exceeded'
                    : 'Runtime Error',
      statusId:      result.result === 'success' ? 3 : null,
      stdout:        result.stdout || '',
      stderr:        result.stderr || '',
      compileOutput: result.build_stderr || '',
      time:          result.time,
      memory:        result.memory ? Math.round(Number(result.memory) / 1024) : undefined, // bytes → KB
    });
  } catch (err) {
    console.error('/execute error:', err.message);
    res.status(500).json({ error: 'Could not run the code. Please try again.' });
  }
});

// ══════════════════════════════════════════════
// BUG REPORT ROUTES
// ══════════════════════════════════════════════

// ── POST /bug-reports ──────────────────────────
app.post('/bug-reports', requireAuth, async (req, res) => {
  const description = String(req.body?.description || '').trim();
  const pageContext = String(req.body?.page_context || '').slice(0, 255);

  if (!description) {
    return res.status(400).json({ error: 'Please describe the bug before submitting.' });
  }
  if (description.length > 2000) {
    return res.status(400).json({ error: 'Description is too long (max 2000 characters).' });
  }

  try {
    await db.query(
      `INSERT INTO bug_reports (user_id, description, page_context) VALUES (?, ?, ?)`,
      [req.user.userId, description, pageContext || null]
    );
    res.status(201).json({ message: 'Thanks — your bug report has been submitted.' });
  } catch (err) {
    console.error('/bug-reports error:', err.message);
    res.status(500).json({ error: 'Could not submit bug report. Please try again.' });
  }
});

// ══════════════════════════════════════════════
// ADMIN ROUTES
// ══════════════════════════════════════════════

// ── GET /admin/stats ───────────────────────────
app.get('/admin/stats', requireAdmin, async (req, res) => {
  try {
    const [[userCount]]     = await db.query('SELECT COUNT(*) as count FROM users');
    const [[analysisCount]] = await db.query('SELECT COUNT(*) as count FROM analyses');
    const [[issuesCount]]   = await db.query('SELECT SUM(issues_found) as count FROM analyses');
    const [[avgScore]]      = await db.query('SELECT AVG(fusion_score) as avg FROM analyses');
    const [riskBreakdown]   = await db.query(
      'SELECT LOWER(risk_level) AS risk_level, COUNT(*) as count FROM analyses GROUP BY LOWER(risk_level)'
    );
    // Top languages by how many different users analyzed code in them
    // (so one very active user does not decide the ranking); the number
    // of analyses breaks ties and is shown next to it.
    const [langBreakdown]   = await db.query(
      `SELECT LOWER(language) AS language, COUNT(DISTINCT user_id) AS users, COUNT(*) AS analyses
         FROM analyses
        WHERE language IS NOT NULL AND language <> ''
        GROUP BY LOWER(language) ORDER BY users DESC, analyses DESC LIMIT 5`
    );
    const [recentUsers]     = await db.query(
      'SELECT id, username, email, role, created_at, last_login FROM users ORDER BY created_at DESC LIMIT 5'
    );

    // The last 7 days, for the "+N this week" lines.
    const [[weekUsers]]    = await db.query(
      'SELECT COUNT(*) AS count FROM users WHERE created_at >= NOW() - INTERVAL 7 DAY'
    );
    const [[weekAnalyses]] = await db.query(
      `SELECT COUNT(*) AS count, COALESCE(SUM(issues_found), 0) AS issues, AVG(fusion_score) AS avg
       FROM analyses WHERE created_at >= NOW() - INTERVAL 7 DAY`
    );

    // Latest analyses for the overview list.
    const [recentAnalyses] = await db.query(
      `SELECT a.id, u.username, a.language, a.issues_found, a.risk_level, a.fusion_score, a.created_at
       FROM analyses a JOIN users u ON u.id = a.user_id
       ORDER BY a.created_at DESC LIMIT 6`
    );

    // Bug reports that still need attention (null if the table is missing).
    let bugReports = null;
    try {
      const [bugRows] = await db.query(
        "SELECT status, COUNT(*) AS count FROM bug_reports WHERE status IN ('open', 'in_progress') GROUP BY status"
      );
      bugReports = { open: 0, in_progress: 0 };
      for (const r of bugRows) bugReports[r.status] = Number(r.count) || 0;
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }

    res.json({
      totals: {
        users        : userCount.count,
        analyses     : analysisCount.count,
        issues_found : issuesCount.count || 0,
        avg_score    : round(avgScore.avg || 0, 2)
      },
      week: {
        users     : Number(weekUsers.count) || 0,
        analyses  : Number(weekAnalyses.count) || 0,
        issues    : Number(weekAnalyses.issues) || 0,
        avg_score : round(weekAnalyses.avg || 0, 2)
      },
      risk_breakdown  : riskBreakdown,
      lang_breakdown  : langBreakdown,
      recent_users    : recentUsers,
      recent_analyses : recentAnalyses,
      bug_reports     : bugReports
    });

  } catch (err) {
    console.error('/admin/stats error:', err.message);
    res.status(500).json({ error: 'Could not fetch stats.' });
  }
});

// ── GET /admin/trends ──────────────────────────
// Analyses, users and issues per day (Philippine time) over the last 7,
// 30 or 90 days, for the Activity charts on the admin dashboard. Days
// without analyses are left out; the page fills them in with zeros.
// Minutes to add to the database clock to get Philippine time (UTC+8),
// whatever time zone the database itself runs in.
async function phShiftMinutes() {
  const [[tz]] = await db.query('SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW()) AS offset_min');
  return 480 - Math.round((Number(tz.offset_min) || 0) / 15) * 15;
}
// First and last Philippine date of the last `days` days.
function phRange(days) {
  const today = new Date(Date.now() + 8 * 3600e3);
  return {
    from: new Date(today.getTime() - (days - 1) * 86400e3).toISOString().slice(0, 10),
    to:   today.toISOString().slice(0, 10),
  };
}

app.get('/admin/trends', requireAdmin, async (req, res) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  try {
    const shift = await phShiftMinutes();
    const { from, to } = phRange(days);
    const [rows] = await db.query(
      `SELECT DATE_FORMAT(created_at + INTERVAL ? MINUTE, '%Y-%m-%d') AS day_ph,
              COUNT(*) AS analyses, COUNT(DISTINCT user_id) AS users,
              COALESCE(SUM(warning_count), 0)  AS warnings,
              COALESCE(SUM(error_count), 0)    AS errors,
              COALESCE(SUM(critical_count), 0) AS critical
         FROM analyses
        WHERE created_at + INTERVAL ? MINUTE >= ?
        GROUP BY day_ph ORDER BY day_ph`, [shift, shift, from]);
    res.json({
      days, from, to,
      rows: rows.map(r => ({
        day: r.day_ph, analyses: Number(r.analyses), users: Number(r.users),
        warnings: Number(r.warnings), errors: Number(r.errors), critical: Number(r.critical)
      }))
    });
  } catch (err) {
    console.error('/admin/trends error:', err.message);
    res.status(500).json({ error: 'Could not load the activity charts.' });
  }
});

// ── GET /admin/report ──────────────────────────
// Everything the Reports tab draws, for the last 7, 30 or 90 days
// (Philippine dates) and the tab's filters (?risk= and ?language=):
//   totals     analyses, users, issues by severity, average risk score
//   per_day    the same per day (days without analyses are left out)
//   risk       analyses per risk level (language filter only, so the
//              split still shows every level)
//   languages  users, analyses and average risk score per language
app.get('/admin/report', requireAdmin, async (req, res) => {
  const days  = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const riskQ = String(req.query.risk || '').trim().toLowerCase();
  const langQ = String(req.query.language || '').trim().slice(0, 50);
  const risk  = ANALYSIS_RISKS.includes(riskQ) ? riskQ : null;
  try {
    const shift = await phShiftMinutes();
    const { from, to } = phRange(days);
    // Period + language (+ risk unless leaveRisk) as a WHERE clause.
    const filter = (leaveRisk = false) => {
      const where = ['a.created_at + INTERVAL ? MINUTE >= ?'], params = [shift, from];
      if (langQ) { where.push('LOWER(a.language) = LOWER(?)'); params.push(langQ); }
      if (risk && !leaveRisk) { where.push('LOWER(a.risk_level) = ?'); params.push(risk); }
      return { sql: 'WHERE ' + where.join(' AND '), params };
    };
    const f = filter(), fNoRisk = filter(true);
    const SUMS = `COUNT(*) AS analyses, COUNT(DISTINCT a.user_id) AS users,
                  COALESCE(SUM(a.issues_found), 0)   AS issues,
                  COALESCE(SUM(a.warning_count), 0)  AS warnings,
                  COALESCE(SUM(a.error_count), 0)    AS errors,
                  COALESCE(SUM(a.critical_count), 0) AS critical,
                  AVG(a.fusion_score)                AS avg_score`;
    const [[totals]] = await db.query(`SELECT ${SUMS} FROM analyses a ${f.sql}`, f.params);
    const [perDay] = await db.query(
      `SELECT DATE_FORMAT(a.created_at + INTERVAL ? MINUTE, '%Y-%m-%d') AS day_ph, ${SUMS}
         FROM analyses a ${f.sql} GROUP BY day_ph ORDER BY day_ph`, [shift, ...f.params]);
    const [riskRows] = await db.query(
      `SELECT LOWER(a.risk_level) AS risk, COUNT(*) AS n FROM analyses a ${fNoRisk.sql}
        GROUP BY LOWER(a.risk_level)`, fNoRisk.params);
    const [langRows] = await db.query(
      `SELECT LOWER(a.language) AS language, COUNT(DISTINCT a.user_id) AS users, COUNT(*) AS analyses,
              AVG(a.fusion_score) AS avg_score
         FROM analyses a ${f.sql} AND a.language IS NOT NULL AND a.language <> ''
        GROUP BY LOWER(a.language) ORDER BY users DESC, analyses DESC LIMIT 10`, f.params);

    const num = (v) => Number(v) || 0;
    const score = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 1000) / 1000);
    const riskSplit = { low: 0, medium: 0, high: 0, critical: 0 };
    for (const r of riskRows) if (r.risk in riskSplit) riskSplit[r.risk] = num(r.n);
    res.json({
      days, from, to, filters: { risk, language: langQ || null },
      totals: {
        analyses: num(totals.analyses), users: num(totals.users), issues: num(totals.issues),
        warnings: num(totals.warnings), errors: num(totals.errors), critical: num(totals.critical),
        avg_score: score(totals.avg_score),
      },
      per_day: perDay.map(r => ({
        day: r.day_ph, analyses: num(r.analyses), users: num(r.users),
        warnings: num(r.warnings), errors: num(r.errors), critical: num(r.critical),
        avg_score: score(r.avg_score),
      })),
      risk: riskSplit,
      languages: langRows.map(r => ({ language: r.language, users: num(r.users), analyses: num(r.analyses), avg_score: score(r.avg_score) })),
    });
  } catch (err) {
    console.error('/admin/report error:', err.message);
    res.status(500).json({ error: 'Could not build the report.' });
  }
});

// ── GET /admin/users ───────────────────────────
app.get('/admin/users', requireAdmin, async (req, res) => {
  const list = banCols => db.query(`
      SELECT u.id, u.username, u.email, u.role, u.created_at, u.last_login,${banCols}
             COUNT(a.id) as total_analyses
      FROM users u
      LEFT JOIN analyses a ON a.user_id = u.id
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `);
  try {
    let rows;
    try {
      [rows] = await list(' u.banned_at, u.ban_reason,');
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      [rows] = await list('');   // ban columns not added yet
    }
    // Beat Point balances (0 if the table is not there yet).
    const bal = await balancesFor(rows.map(r => r.id)).catch(() => ({}));
    rows.forEach(r => { r.beat_points = bal[r.id] || 0; });
    res.json({ users: rows });
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch users.' });
  }
});

// ── GET /admin/users/search ────────────────────
app.get('/admin/users/search', requireAdmin, async (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'Search query required.' });
  try {
    const [users] = await db.query(
      `SELECT id, username, email, role, created_at
       FROM users
       WHERE username LIKE ? OR email LIKE ?
       ORDER BY created_at DESC`,
      [`%${q}%`, `%${q}%`]
    );
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: 'Could not search users.' });
  }
});

// ── PUT /admin/users/:id/role ──────────────────
app.put('/admin/users/:id/role', requireAdmin, async (req, res) => {
  const { role } = req.body;
  const { id }   = req.params;
  if (!['user', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role. Must be "user" or "admin".' });
  }
  if (parseInt(id) === req.user.userId) {
    return res.status(400).json({ error: 'You cannot change your own role.' });
  }
  try {
    await db.query('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    // Force any of this user's existing sessions to re-authenticate so the
    // role change (e.g. an admin demotion) takes effect immediately instead
    // of waiting out the old token's remaining lifetime.
    await db.query('DELETE FROM sessions WHERE user_id = ?', [id]);
    res.json({ message: `User role updated to ${role}.` });
  } catch (err) {
    res.status(500).json({ error: 'Could not update role.' });
  }
});

// ── PUT /admin/users/:id/ban ───────────────────
// { banned: true, reason } bans: the user is signed out everywhere and
// can't log in (password or Google) until unbanned. { banned: false }
// lifts the ban. Admins can't be banned; demote them first.
app.put('/admin/users/:id/ban', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const banned = req.body?.banned === true;
  const reason = String(req.body?.reason || '').trim().slice(0, 255) || null;
  if (id === req.user.userId) {
    return res.status(400).json({ error: 'You cannot ban your own account.' });
  }
  try {
    const [[target]] = await db.query('SELECT id, role FROM users WHERE id = ? LIMIT 1', [id]);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (banned && target.role === 'admin') {
      return res.status(400).json({ error: 'Demote this admin before banning them.' });
    }
    await db.query(
      'UPDATE users SET banned_at = ?, ban_reason = ? WHERE id = ?',
      banned ? [new Date(), reason, id] : [null, null, id]
    );
    if (banned) await db.query('DELETE FROM sessions WHERE user_id = ?', [id]);
    res.json({ message: banned ? 'User banned.' : 'Ban lifted.' });
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ error: 'Run the ban migration first (users.banned_at and users.ban_reason are missing).' });
    }
    console.error('/admin/users/:id/ban error:', err.message);
    res.status(500).json({ error: 'Could not update the ban.' });
  }
});

// ── DELETE /admin/users/:id ────────────────────
app.delete('/admin/users/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (parseInt(id) === req.user.userId) {
    return res.status(400).json({ error: 'You cannot delete your own account.' });
  }
  try {
    // Revoke any active sessions first so a deleted account's still-valid
    // JWT can't keep being used against endpoints that don't re-check users.
    await db.query('DELETE FROM sessions WHERE user_id = ?', [id]);
    // Their saved tracks: remember the R2 keys, remove the rows, then the
    // files (best effort — a failure there doesn't block the delete).
    const [tracks] = await db.query(
      'SELECT storage_key FROM audio_uploads WHERE user_id = ? AND storage_key IS NOT NULL', [id]
    );
    await db.query('DELETE FROM audio_uploads WHERE user_id = ?', [id]);
    await db.query('DELETE FROM users WHERE id = ?', [id]);
    if (storageEnabled && tracks.length) {
      deleteObjects(tracks.map(t => t.storage_key))
        .catch(err => console.error('[storage] could not delete a removed user\'s tracks:', err.message));
    }
    res.json({ message: 'User deleted successfully.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete user.' });
  }
});

// ── Admin invite links ─────────────────────────
// There's no public way to sign up as an admin. An existing admin creates
// a one-time invite link (optionally locked to one email); the invitee
// opens it while logged in to a normal, verified account and accepts it.
// Links expire after ADMIN_INVITE_HOURS, work once, can be revoked, and
// only a SHA-256 of the token is stored.
const ADMIN_INVITE_HOURS = 48;
const INVALID_INVITE = 'This invite link is invalid, has expired, or has already been used. Ask an admin for a new one.';

function hashInviteToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// "roland@gmail.com" -> "r****d@gmail.com", so a leaked link doesn't
// reveal the full address it's locked to.
function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  if (!domain) return '';
  const hidden = name.length <= 2 ? name[0] + '*' : name[0] + '*'.repeat(Math.min(name.length - 2, 6)) + name[name.length - 1];
  return `${hidden}@${domain}`;
}

async function findUsableInvite(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const [rows] = await db.query(
    `SELECT id, email FROM admin_invites
      WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
      LIMIT 1`,
    [hashInviteToken(token)]
  );
  return rows[0] || null;
}

// ── POST /admin/invites ────────────────────────
app.post('/admin/invites', requireAdmin, async (req, res) => {
  const email = String(req.body?.email || '').trim();
  if (email && (!EMAIL_PATTERN.test(email) || email.length > 254)) {
    return res.status(400).json({ error: 'Please enter a valid email address, or leave it empty.' });
  }
  try {
    const token = crypto.randomBytes(32).toString('hex');
    const [result] = await db.query(
      `INSERT INTO admin_invites (token_hash, email, created_by, expires_at)
       VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
      [hashInviteToken(token), email || null, req.user.userId, ADMIN_INVITE_HOURS]
    );
    res.status(201).json({
      id: result.insertId,
      link: `${APP_URL}/admin-invite.html?token=${token}`,
      email: email || null,
      expiresInHours: ADMIN_INVITE_HOURS
    });
  } catch (err) {
    console.error('POST /admin/invites error:', err.message);
    res.status(500).json({ error: 'Could not create the invite.' });
  }
});

// ── GET /admin/invites ─────────────────────────
app.get('/admin/invites', requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT i.id, i.email, i.created_at, i.expires_at, i.used_at, i.revoked_at,
              c.username AS created_by, u.username AS used_by,
              CASE
                WHEN i.used_at    IS NOT NULL THEN 'used'
                WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                WHEN i.expires_at <= NOW()    THEN 'expired'
                ELSE 'active'
              END AS status
         FROM admin_invites i
         LEFT JOIN users c ON c.id = i.created_by
         LEFT JOIN users u ON u.id = i.used_by
        ORDER BY i.created_at DESC
        LIMIT 50`
    );
    res.json({ invites: rows });
  } catch (err) {
    console.error('GET /admin/invites error:', err.message);
    res.status(500).json({ error: 'Could not load invites.' });
  }
});

// ── DELETE /admin/invites/:id ──────────────────
// Revokes an invite that hasn't been used yet.
app.delete('/admin/invites/:id', requireAdmin, async (req, res) => {
  try {
    const [result] = await db.query(
      'UPDATE admin_invites SET revoked_at = NOW() WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL',
      [req.params.id]
    );
    if (result.affectedRows === 0) {
      return res.status(400).json({ error: 'That invite was already used or revoked.' });
    }
    res.json({ message: 'Invite revoked.' });
  } catch (err) {
    console.error('DELETE /admin/invites error:', err.message);
    res.status(500).json({ error: 'Could not revoke the invite.' });
  }
});

// ── POST /auth/admin-invite/check ──────────────
// Lets admin-invite.html tell the visitor up front whether the link still
// works (and which email it's for) before they log in. Not on authLimiter:
// the page calls it on every visit (before and after logging in), and a
// 256-bit token can't be guessed anyway; the general limiter still applies.
app.post('/auth/admin-invite/check', async (req, res) => {
  try {
    const invite = await findUsableInvite(req.body?.token);
    if (!invite) return res.json({ valid: false, error: INVALID_INVITE });
    res.json({ valid: true, emailHint: invite.email ? maskEmail(invite.email) : null, expiresInHours: ADMIN_INVITE_HOURS });
  } catch (err) {
    console.error('/auth/admin-invite/check error:', err.message);
    res.status(500).json({ error: 'Could not check the invite. Please try again.' });
  }
});

// ── POST /auth/admin-invite/accept ─────────────
app.post('/auth/admin-invite/accept', requireAuth, authLimiter, async (req, res) => {
  try {
    const invite = await findUsableInvite(req.body?.token);
    if (!invite) return res.status(400).json({ error: INVALID_INVITE });

    const [users] = await db.query('SELECT id, email, role FROM users WHERE id = ? LIMIT 1', [req.user.userId]);
    if (users.length === 0) return res.status(404).json({ error: 'User not found.' });
    const me = users[0];

    if (me.role === 'admin') {
      return res.status(400).json({ error: "Your account is already an admin, so this invite wasn't used. You can pass it on to the person it was meant for." });
    }
    if (invite.email && invite.email.toLowerCase() !== String(me.email).toLowerCase()) {
      return res.status(403).json({
        error: `This invite is for ${maskEmail(invite.email)}. Log in with that account to accept it.`
      });
    }

    // Claim the invite first so it can't be used twice, even by two
    // requests at the same moment.
    const [claim] = await db.query(
      `UPDATE admin_invites SET used_at = NOW(), used_by = ?
        WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`,
      [me.id, invite.id]
    );
    if (claim.affectedRows === 0) return res.status(400).json({ error: INVALID_INVITE });

    await db.query("UPDATE users SET role = 'admin' WHERE id = ?", [me.id]);
    // Same as Promote: end existing sessions so the new role takes effect
    // on the next login.
    await db.query('DELETE FROM sessions WHERE user_id = ?', [me.id]);
    await db.query(
      'INSERT INTO notifications (user_id, message, type) VALUES (?, ?, ?)',
      [me.id, 'You are now a BugBeat admin. Open the Admin page from the ☰ menu.', 'system']
    );

    res.json({ message: 'You are now an admin. Please log in again to open the Admin page.' });
  } catch (err) {
    console.error('/auth/admin-invite/accept error:', err.message);
    res.status(500).json({ error: 'Could not accept the invite. Please try again.' });
  }
});

// ── GET /admin/analyses ────────────────────────
// Optional filters: ?risk=low|medium|high|critical and ?language=python.
// Filtering happens here, so it covers every analysis and not only the
// latest 100 that are listed. Also returns, for the filter controls:
//   risk_counts — how many analyses per risk level (language filter applied)
//   languages   — every language that has analyses, with its count
//   total       — how many analyses match both filters
const ANALYSIS_RISKS = ['low', 'medium', 'high', 'critical'];
app.get('/admin/analyses', requireAdmin, async (req, res) => {
  const riskQ = typeof req.query.risk === 'string' ? req.query.risk.trim().toLowerCase() : '';
  const langQ = typeof req.query.language === 'string' ? req.query.language.trim().slice(0, 50) : '';
  const risk = ANALYSIS_RISKS.includes(riskQ) ? riskQ : null;
  const language = langQ || null;
  try {
    const langWhere  = language ? 'WHERE LOWER(a.language) = LOWER(?)' : '';
    const langParams = language ? [language] : [];

    const [countRows] = await db.query(
      `SELECT LOWER(a.risk_level) AS risk, COUNT(*) AS n
       FROM analyses a
       JOIN users u ON u.id = a.user_id
       ${langWhere}
       GROUP BY LOWER(a.risk_level)`,
      langParams
    );
    const risk_counts = { low: 0, medium: 0, high: 0, critical: 0 };
    for (const r of countRows) if (r.risk in risk_counts) risk_counts[r.risk] = Number(r.n) || 0;

    const where  = [];
    const params = [];
    if (language) { where.push('LOWER(a.language) = LOWER(?)'); params.push(language); }
    if (risk)     { where.push('LOWER(a.risk_level) = ?');      params.push(risk); }
    const [rows] = await db.query(
      `SELECT a.id, u.username, a.language, a.total_lines,
              a.issues_found, a.risk_level, a.fusion_score, a.created_at
       FROM analyses a
       JOIN users u ON u.id = a.user_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY a.created_at DESC
       LIMIT 100`,
      params
    );

    const [langRows] = await db.query(
      `SELECT LOWER(a.language) AS language, COUNT(*) AS n
       FROM analyses a
       JOIN users u ON u.id = a.user_id
       WHERE a.language IS NOT NULL AND a.language <> ''
       GROUP BY LOWER(a.language)
       ORDER BY n DESC, language ASC`
    );

    const total = risk
      ? risk_counts[risk]
      : Object.values(risk_counts).reduce((s, n) => s + n, 0);

    res.json({
      analyses: rows,
      total,
      risk_counts,
      languages: langRows.map(r => ({ language: r.language, count: Number(r.n) || 0 })),
      filters: { risk, language }
    });
  } catch (err) {
    console.error('/admin/analyses error:', err.message);
    res.status(500).json({ error: 'Could not fetch analyses.' });
  }
});

// ── GET /admin/export/:kind ────────────────────
// CSV download of every row (not only the rows listed on the page):
//   analyses  — same ?risk= and ?language= filters as the Analyses tab
//   payments  — same ?status= filter as the Payments tab
//   users     — every account, with its number of analyses
function toCsv(header, rows) {
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    let s = v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : String(v);
    // Keeps spreadsheet apps from treating a value as a formula.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [header, ...rows].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
app.get('/admin/export/:kind', requireAdmin, async (req, res) => {
  const kind  = req.params.kind;
  const stamp = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);   // PH date
  try {
    let header, rows;
    if (kind === 'analyses') {
      const riskQ = String(req.query.risk || '').trim().toLowerCase();
      const langQ = String(req.query.language || '').trim().slice(0, 50);
      const where = [], params = [];
      if (langQ) { where.push('LOWER(a.language) = LOWER(?)'); params.push(langQ); }
      if (ANALYSIS_RISKS.includes(riskQ)) { where.push('LOWER(a.risk_level) = ?'); params.push(riskQ); }
      const [list] = await db.query(
        `SELECT a.id, u.username, a.language, a.total_lines, a.issues_found, a.clean_count,
                a.warning_count, a.error_count, a.critical_count, a.risk_level, a.fusion_score, a.created_at
           FROM analyses a JOIN users u ON u.id = a.user_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY a.created_at DESC`, params);
      header = ['ID', 'User', 'Language', 'Lines', 'Issues', 'Clean', 'Warnings', 'Errors', 'Critical', 'Risk level', 'Score', 'Date'];
      rows = list.map(a => [a.id, a.username, a.language, a.total_lines, a.issues_found, a.clean_count,
        a.warning_count, a.error_count, a.critical_count, a.risk_level, a.fusion_score, a.created_at]);
    } else if (kind === 'payments') {
      const status = ['pending', 'paid', 'failed', 'expired'].includes(req.query.status) ? req.query.status : null;
      const [list] = await db.query(
        `SELECT pm.id, u.username, u.email, pp.billing, pp.duration_days, pm.amount_centavos,
                pm.status, pm.test_mode, pm.created_at, pm.paid_at
           FROM payments pm JOIN users u ON u.id = pm.user_id JOIN plan_prices pp ON pp.id = pm.price_id
          ${status ? 'WHERE pm.status = ?' : ''}
          ORDER BY pm.created_at DESC, pm.id DESC`, status ? [status] : []);
      header = ['ID', 'User', 'Email', 'Billing', 'Days', 'Amount (PHP)', 'Status', 'Test mode', 'Started', 'Paid'];
      rows = list.map(p => [p.id, p.username, p.email, p.billing === 'auto_renew' ? 'Auto-renew' : 'Paid once',
        p.duration_days, (Number(p.amount_centavos || 0) / 100).toFixed(2), p.status, p.test_mode ? 'Yes' : 'No',
        p.created_at, p.paid_at]);
    } else if (kind === 'users') {
      const [list] = await db.query(
        `SELECT u.id, u.username, u.email, u.role, u.created_at, u.last_login, COUNT(a.id) AS analyses
           FROM users u LEFT JOIN analyses a ON a.user_id = u.id
          GROUP BY u.id ORDER BY u.created_at DESC`);
      const bal = await balancesFor(list.map(u => u.id)).catch(() => ({}));
      header = ['ID', 'Username', 'Email', 'Role', 'Analyses', 'Beat Points', 'Joined', 'Last login'];
      rows = list.map(u => [u.id, u.username, u.email, u.role, u.analyses, bal[u.id] || 0, u.created_at, u.last_login]);
    } else {
      return res.status(404).json({ error: 'Unknown export.' });
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bugbeat-${kind}-${stamp}.csv"`);
    res.send(toCsv(header, rows));
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return res.status(500).json({ error: 'That table does not exist yet.' });
    console.error('/admin/export error:', err.message);
    res.status(500).json({ error: 'Could not export the data.' });
  }
});

// ── GET /admin/bug-reports ─────────────────────
app.get('/admin/bug-reports', requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT b.id, u.username, b.description, b.page_context, b.status, b.created_at
      FROM bug_reports b
      JOIN users u ON u.id = b.user_id
      ORDER BY b.created_at DESC
      LIMIT 200
    `);
    res.json({ bug_reports: rows });
  } catch (err) {
    console.error('/admin/bug-reports error:', err.message);
    res.status(500).json({ error: 'Could not fetch bug reports.' });
  }
});

// ── PATCH /admin/bug-reports/:id/status ────────
const VALID_BUG_STATUSES = new Set(['open', 'in_progress', 'resolved']);
app.patch('/admin/bug-reports/:id/status', requireAdmin, async (req, res) => {
  const { status } = req.body;
  const { id }      = req.params;
  if (!VALID_BUG_STATUSES.has(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  try {
    const [rows] = await db.query(
      'SELECT user_id, description, status FROM bug_reports WHERE id = ?', [id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Bug report not found.' });
    const report = rows[0];

    await db.query('UPDATE bug_reports SET status = ? WHERE id = ?', [status, id]);

    // Let the person who reported it know, in their 🔔 notifications,
    // when work starts on it and when it's fixed. A failure here doesn't
    // undo the status change.
    if (report.status !== status && status !== 'open') {
      const desc = String(report.description || '').replace(/\s+/g, ' ').trim();
      const short = desc.length > 60 ? desc.slice(0, 59) + '…' : desc;
      const message = status === 'resolved'
        ? `Your bug report "${short}" has been resolved. Thanks for reporting it!`
        : `Your bug report "${short}" is now in progress. The team is working on it.`;
      try {
        await db.query(
          'INSERT INTO notifications (user_id, message, type) VALUES (?, ?, ?)',
          [report.user_id, message, 'system']
        );
      } catch (err) {
        console.warn('[bug-reports] could not notify the reporter:', err.message);
      }
    }

    res.json({ message: 'Status updated.' });
  } catch (err) {
    console.error('/admin/bug-reports/:id/status error:', err.message);
    res.status(500).json({ error: 'Could not update status.' });
  }
});

// ══════════════════════════════════════════════
// BROADCASTS (admin announcements)
// ══════════════════════════════════════════════
// An admin sends one message to everyone, e.g. planned maintenance or a
// new update. Each broadcast:
//   • is saved in `announcements`,
//   • is added to every user's 🔔 notifications (type broadcast_<kind>,
//     message "<title>\n<body>"),
//   • shows as a banner at the top of the main page until it expires or
//     an admin ends it (GET /announcements/active),
//   • can optionally be emailed to every user through Brevo. Emails are
//     sent in the background after the admin gets a reply, and progress
//     is saved on the row (email_status / emailed_count / email_error).
//     Brevo's free plan allows 300 emails a day; if Brevo refuses because
//     of that, sending stops and the reason is shown in the admin list.
const BROADCAST_KINDS = {
  info:        { label: 'Announcement', emoji: 'ℹ️' },
  maintenance: { label: 'Maintenance',  emoji: '🛠️' },
  update:      { label: 'Update',       emoji: '✨' }
};
const BROADCAST_TITLE_MAX   = 100;
const BROADCAST_MESSAGE_MAX = 1000;
const BROADCAST_EXPIRY_HOURS = new Set([1, 6, 24, 72, 168]); // or 0 = until ended

function broadcastStatus(row) {
  if (row.ended_at) return 'ended';
  if (row.expires_at && new Date(row.expires_at) <= new Date()) return 'expired';
  return 'active';
}

async function emailBroadcast(announcementId, { kind, title, message }) {
  const info = BROADCAST_KINDS[kind];
  const setEmail = (fields) => db.query('UPDATE announcements SET ? WHERE id = ?', [fields, announcementId])
    .catch(err => console.error('[broadcast] could not save email progress:', err.message));

  let users;
  try {
    [users] = await db.query("SELECT email, username FROM users WHERE email IS NOT NULL AND email <> ''");
  } catch (err) {
    await setEmail({ email_status: 'failed', email_error: 'Could not read the user list.' });
    return;
  }
  await setEmail({ email_status: 'sending', email_total: users.length, emailed_count: 0 });

  const subject = `[BugBeat] ${info.label}: ${title}`;
  const bodyHtml = escapeHtml(message).replace(/\r?\n/g, '<br>');
  let sent = 0;
  let stopError = null;

  // A few at a time, so a large list doesn't flood Brevo.
  const queue = users.slice();
  async function worker() {
    while (queue.length && !stopError) {
      const u = queue.shift();
      const name = u.username || 'there';
      try {
        await sendBrevoEmail({
          to: u.email,
          subject,
          text:
            `Hi ${name},\n\n${info.label}: ${title}\n\n${message}\n\n` +
            `Open BugBeat: ${APP_URL}\n\n— BugBeat`,
          html:
            `<p>Hi ${escapeHtml(name)},</p>` +
            `<p style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#666;margin:16px 0 4px">${escapeHtml(info.label)}</p>` +
            `<p style="font-size:18px;font-weight:700;margin:0 0 12px">${escapeHtml(title)}</p>` +
            `<p style="line-height:1.5">${bodyHtml}</p>` +
            `<p><a href="${escapeHtml(APP_URL)}">Open BugBeat</a></p>`
        });
        sent++;
        if (sent % 10 === 0) await setEmail({ emailed_count: sent });
      } catch (err) {
        console.error(`[broadcast] email to user failed: ${err.message}`);
        // 401/402/403/429: bad key, out of credits or daily limit, too many
        // requests — the rest would fail the same way, so stop here.
        if (/Brevo responded (401|402|403|429)/.test(err.message)) {
          stopError = /402|429/.test(err.message)
            ? 'Brevo stopped sending (daily email limit or credits reached).'
            : 'Brevo refused the request (check BREVO_API_KEY on Render).';
        }
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);

  const status = stopError ? (sent ? 'partial' : 'failed')
               : sent === users.length ? 'done'
               : sent ? 'partial' : 'failed';
  await setEmail({
    email_status: status,
    emailed_count: sent,
    email_error: stopError || (sent < users.length ? `${users.length - sent} email(s) could not be sent.` : null)
  });
  console.log(`[broadcast] #${announcementId}: emailed ${sent}/${users.length}`);
}

// ── POST /admin/announcements ──────────────────
app.post('/admin/announcements', requireAdmin, async (req, res) => {
  const kind      = String(req.body?.kind || 'info');
  const title     = String(req.body?.title || '').trim();
  const message   = String(req.body?.message || '').trim();
  const hours     = Number(req.body?.expires_hours ?? 24);
  const sendEmail = req.body?.send_email === true;

  if (!BROADCAST_KINDS[kind]) {
    return res.status(400).json({ error: 'Please choose a type.' });
  }
  if (!title || title.length > BROADCAST_TITLE_MAX) {
    return res.status(400).json({ error: `Please enter a title (up to ${BROADCAST_TITLE_MAX} characters).` });
  }
  if (!message || message.length > BROADCAST_MESSAGE_MAX) {
    return res.status(400).json({ error: `Please enter a message (up to ${BROADCAST_MESSAGE_MAX} characters).` });
  }
  if (hours !== 0 && !BROADCAST_EXPIRY_HOURS.has(hours)) {
    return res.status(400).json({ error: 'Please choose how long the banner stays up.' });
  }
  if (sendEmail && (!BREVO_API_KEY || !BREVO_SENDER_EMAIL)) {
    return res.status(503).json({ error: 'Email is not set up on the server (BREVO_API_KEY / BREVO_SENDER_EMAIL). Send it without email, or set those first.' });
  }

  try {
    const [result] = await db.query(
      `INSERT INTO announcements (kind, title, message, created_by, expires_at, email_status)
       VALUES (?, ?, ?, ?, ${hours ? 'DATE_ADD(NOW(), INTERVAL ? HOUR)' : 'NULL'}, ?)`,
      hours
        ? [kind, title, message, req.user.userId, hours, sendEmail ? 'queued' : 'none']
        : [kind, title, message, req.user.userId, sendEmail ? 'queued' : 'none']
    );
    const id = result.insertId;

    // One notification per user, in a single statement.
    const [notified] = await db.query(
      `INSERT INTO notifications (user_id, message, type)
       SELECT id, ?, ? FROM users`,
      [`${title}\n${message}`, `broadcast_${kind}`]
    );

    res.status(201).json({
      id,
      notified: notified.affectedRows,
      emailing: sendEmail,
      message: sendEmail
        ? `Sent to ${notified.affectedRows} users. Emails are being sent now; check the list below for progress.`
        : `Sent to ${notified.affectedRows} users.`
    });

    if (sendEmail) {
      emailBroadcast(id, { kind, title, message })
        .catch(err => console.error('[broadcast] email job failed:', err.message));
    }
  } catch (err) {
    console.error('/admin/announcements error:', err.message);
    res.status(500).json({ error: 'Could not send the broadcast. Please try again.' });
  }
});

// ── GET /admin/announcements ───────────────────
app.get('/admin/announcements', requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT a.id, a.kind, a.title, a.message, a.created_at, a.expires_at, a.ended_at,
              a.email_status, a.emailed_count, a.email_total, a.email_error,
              u.username AS created_by
         FROM announcements a
         LEFT JOIN users u ON u.id = a.created_by
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT 50`
    );
    res.json({ announcements: rows.map(r => ({ ...r, status: broadcastStatus(r) })) });
  } catch (err) {
    console.error('GET /admin/announcements error:', err.message);
    res.status(500).json({ error: 'Could not load broadcasts.' });
  }
});

// ── POST /admin/announcements/:id/end ──────────
// Takes the banner down now. Notifications already delivered stay.
app.post('/admin/announcements/:id/end', requireAdmin, async (req, res) => {
  try {
    const [result] = await db.query(
      'UPDATE announcements SET ended_at = NOW() WHERE id = ? AND ended_at IS NULL',
      [req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'That broadcast was not found or has already ended.' });
    res.json({ message: 'Banner taken down.' });
  } catch (err) {
    console.error('/admin/announcements/:id/end error:', err.message);
    res.status(500).json({ error: 'Could not end the broadcast.' });
  }
});

// ── GET /announcements/active ──────────────────
// Public on purpose (no login needed): only the banner text, nothing
// about who sent it.
app.get('/announcements/active', async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, kind, title, message, created_at, expires_at
         FROM announcements
        WHERE ended_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
        ORDER BY created_at DESC, id DESC
        LIMIT 3`
    );
    res.json({ announcements: rows });
  } catch (err) {
    console.error('/announcements/active error:', err.message);
    res.status(500).json({ error: 'Could not load announcements.' });
  }
});

// ── Helper ─────────────────────────────────────
function round(val, decimals) {
  return Math.round(val * Math.pow(10, decimals)) / Math.pow(10, decimals);
}

// ── Start ──────────────────────────────────────
// ── Plans and payments (billing.js) ────────────
registerBillingRoutes(app, { clientIp, errorRef });
registerBeatPointRoutes(app, { planFor });

app.listen(PORT, () => {
  console.log(`BugBeat server running on port ${PORT}`);
});