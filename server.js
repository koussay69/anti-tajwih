require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');
const { createCanvas } = require('@napi-rs/canvas');
const nodemailer = require('nodemailer');
const { Resend } = require('resend');
const dns = require('dns');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const JWT_SECRET = process.env.JWT_SECRET || (() => { try { const p = path.join(__dirname, '.jwt_secret'); if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim(); const s = crypto.randomBytes(64).toString('hex'); fs.writeFileSync(p, s); return s; } catch { return crypto.randomBytes(64).toString('hex'); } })();
const ENC_KEY = crypto.createHash('sha256').update(JWT_SECRET).digest(); // 32 bytes for AES-256
const TOKEN_VERSION = 2; // Increment to force all users to re-login
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  let enc = cipher.update(text, 'utf8', 'hex');
  enc += cipher.final('hex');
  return iv.toString('hex') + ':' + enc + ':' + cipher.getAuthTag().toString('hex');
}
function decrypt(encoded) {
  const parts = encoded.split(':');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
  decipher.setAuthTag(tag);
  let dec = decipher.update(parts[1], 'hex', 'utf8');
  dec += decipher.final('utf8');
  return dec;
}
const BCRYPT_ROUNDS = 12;
let mailTransporter = null;
const mailerSendToken = (process.env.MAILERSEND_TOKEN || '').trim();
const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
const emailConfigured = !!(mailerSendToken || resendApiKey || mailTransporter);
if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
  try {
    const addresses = dns.resolve4Sync(process.env.SMTP_HOST);
    const host = addresses && addresses.length > 0 ? addresses[0] : process.env.SMTP_HOST;
    mailTransporter = nodemailer.createTransport({
      host,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000
    });
    if (host !== process.env.SMTP_HOST) console.log('SMTP using IPv4:', host);
  } catch (e) {
    console.error('SMTP DNS resolve4 failed:', e.message);
  }
  if (!mailTransporter) {
    mailTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000
    });
  }
}
const FROM_EMAIL = process.env.SMTP_FROM || 'noreply@anti-tajwih.com';

async function sendEmail({ to, subject, html, text }) {
  if (mailerSendToken) {
    const res = await fetch('https://api.mailersend.com/v1/email', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + mailerSendToken,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: { email: FROM_EMAIL },
        to: [{ email: to }],
        subject,
        html,
        text: text || ''
      })
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error('MailerSend error: ' + res.status + ' ' + body.slice(0, 300));
    }
    return;
  }
  if (resendApiKey) {
    const rc = new Resend(resendApiKey);
    const { error } = await rc.emails.send({ from: FROM_EMAIL, to, subject, html, text });
    if (error) throw new Error('Resend error: ' + JSON.stringify(error));
    return;
  }
  if (mailTransporter) {
    await Promise.race([
      mailTransporter.sendMail({ from: FROM_EMAIL, to, subject, html, text }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 30000))
    ]);
    return;
  }
  throw new Error('No email transport configured');
}

const app = express();
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment.');
  process.exit(1);
}

const supabase = SUPABASE_SERVICE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY) : createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const supabaseAdmin = SUPABASE_SERVICE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY) : supabase;

// Ensure comments have created_at column (best-effort migration)
(async () => {
  try {
    await supabaseAdmin.rpc('execute_sql', { sql: 'ALTER TABLE comments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()' });
    await supabaseAdmin.rpc('execute_sql', { sql: `CREATE TABLE IF NOT EXISTS banned_ips (ip_address TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())` });
    await supabaseAdmin.rpc('execute_sql', { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_ip TEXT DEFAULT ''` });
    await supabaseAdmin.rpc('execute_sql', { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_enc TEXT DEFAULT ''` });
  } catch (e) {
    // RPC function may not exist — migration not possible
  }
})();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// SSE broadcast
const sseClients = [];
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(res => res.write(msg));
}
// Periodic cleanup of stale SSE connections
setInterval(() => {
  for (let i = sseClients.length - 1; i >= 0; i--) {
    if (sseClients[i].destroyed) sseClients.splice(i, 1);
  }
}, 60000);

app.set('trust proxy', 1);

const ALLOWED_ORIGINS = [
  'https://anti-tajwih.onrender.com',
  'https://anti-tajwih.onrender.com',
  'http://localhost:3000',
  'http://localhost:' + PORT
];

app.use(cors({
  origin: function (origin, callback) {
    if (origin === 'null') return callback(null, false);
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  credentials: true
}));

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https://*.supabase.co'],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: []
    }
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  frameguard: { action: 'deny' }
}));

app.use(express.json());
app.use(cookieParser());

// Rate limiters
const globalLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, message: { error: 'Too many requests, slow down.' } });
const loginLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, message: { error: 'Too many login attempts.' } });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: { error: 'Too many registrations from this IP.' } });
const bountyLimiter = rateLimit({ windowMs: 60 * 1000, max: 5, message: { error: 'Too many bounty actions.' } });
app.use(globalLimiter);

// Auth middleware — verifies JWT from cookie or Authorization header
function authMiddleware(req, res, next) {
  const token = req.cookies?.token || req.headers?.authorization?.replace('Bearer ', '');
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.tokenVersion !== TOKEN_VERSION) { req.user = null; req.isAdmin = false; return next(); }
      req.user = decoded.username;
      req.isAdmin = decoded.admin === true;
    } catch {
      req.user = null;
      req.isAdmin = false;
    }
  } else {
    req.user = null;
    req.isAdmin = false;
  }
  next();
}
app.use(authMiddleware);

// Helper to set token cookie on response
function setAuthCookie(res, username, admin) {
  const token = jwt.sign({ username, admin: !!admin, tokenVersion: TOKEN_VERSION }, JWT_SECRET, { expiresIn: '7d' });
  res.cookie('token', token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
  return token;
}

app.get('/google86b2930c731ec5e2.html', (req, res) => {
  res.type('html').send('google-site-verification: google86b2930c731ec5e2.html');
});
app.get('/robots.txt', (req, res) => {
  res.type('text').send('User-agent: *\nAllow: /\nSitemap: https://anti-tajwih.onrender.com/sitemap.xml\n');
});
app.get('/sitemap.xml', async (req, res) => {
  const base = 'https://anti-tajwih.onrender.com';
  const client = supabaseAdmin || supabase;
  const { data: docs } = await client.from('documents').select('id').order('id', { ascending: false }).limit(500);
  let urls = `<url><loc>${base}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`;
  for (const d of docs || []) {
    urls += `<url><loc>${base}/?doc=${encodeURIComponent(d.id)}</loc><priority>0.8</priority></url>`;
  }
  res.type('xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
});
// Never let browsers hold on to the HTML shell: it carries the versioned
// asset URLs, so a cached shell would keep serving stale app.js/style.css.
app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) {
    res.set('Cache-Control', 'no-cache, must-revalidate');
  }
  next();
});
app.use(express.static('public', { maxAge: '1d', etag: true, lastModified: true }));

// Track last active timestamp for any request with a user identifier
// SSE endpoint for real-time updates
app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write('event: connected\ndata: {}\n\n');
  sseClients.push(res);
  req.on('close', () => {
    const idx = sseClients.indexOf(res);
    if (idx !== -1) sseClients.splice(idx, 1);
  });
});

// Expose public config to frontend
app.get('/api/config', (req, res) => {
  res.json({
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    smtpConfigured: emailConfigured,
    smtpProvider: mailerSendToken ? 'mailersend' : resendApiKey ? 'resend' : mailTransporter ? 'smtp' : null,
    emailVerificationDisabled: !!process.env.DISABLE_EMAIL_VERIFICATION,
    hasServiceKey: !!SUPABASE_SERVICE_KEY,
    aiModel: GROQ_MODEL
  });
});

// Debug SMTP endpoint
app.get('/api/debug-smtp', async (req, res) => {
  try {
    await sendEmail({
      to: FROM_EMAIL,
      subject: 'SMTP test - Anti-Tajwih',
      html: '<p>If you receive this, email works!</p>'
    });
    res.json({ ok: true, from: FROM_EMAIL, provider: mailerSendToken ? 'mailersend' : resendApiKey ? 'resend' : mailTransporter ? 'smtp' : null });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// Google OAuth callback (redirect flow)
// Logout — clear auth cookie
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('token', { httpOnly: true, secure: true, sameSite: 'strict' });
  res.json({ success: true });
});

// Current user from token
app.get('/api/auth/me', async (req, res) => {
  if (!req.user) return res.json({ user: null });
  const profile = await getUserProfile(req.user);
  if (!profile) return res.json({ user: null });
  res.json({ user: profile.username, admin: !!profile.admin, avatar_url: profile.avatar_url, tokens: profile.tokens });
});

app.get('/api/auth/google/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code) return res.redirect('/?google_error=no_code');

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return res.redirect('/?google_error=not_configured');

  try {
    const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: (req.protocol + '://' + req.get('host') + '/api/auth/google/callback').replace(/\/$/, ''),
        grant_type: 'authorization_code'
      })
    });
    const tokens = await tokenResp.json();
    if (!tokenResp.ok) return res.redirect('/?google_error=token_exchange_failed');

    // Decode the ID token JWT to get user info
    const b64 = tokens.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(b64, 'base64').toString());
    const googleEmail = payload.email;
    if (!googleEmail) return res.redirect('/?google_error=no_email');
    const normalizedEmail = googleEmail.toLowerCase();

    // === LOGIN / SIGN-UP FLOW ===
    let existingUser = await getUserProfile(normalizedEmail);
    if (existingUser && !existingUser.username) existingUser = null;
    if (!existingUser) {
      const { data: byEmail } = await supabase.from('users').select('*').ilike('email', normalizedEmail).maybeSingle();
      existingUser = (byEmail && byEmail.username) ? byEmail : null;
    }
    if (existingUser) {
      if (existingUser.banned) return res.redirect('/?google_error=banned');
      setAuthCookie(res, existingUser.username, existingUser.admin);
      return res.redirect('/?google_auth=1');
    }

    // New Google user — redirect to sign-up with email pre-filled
    res.redirect('/?google_email=' + encodeURIComponent(googleEmail));
  } catch {
    res.redirect('/?google_error=server_error');
  }
});

// Auto-broadcast on any successful mutation
app.use((req, res, next) => {
  if (req.method !== 'GET') {
    const origJson = res.json;
    res.json = function(body) {
      if (body && body.success === true) {
        broadcast('data_changed', {});
      }
      return origJson.call(this, body);
    };
  }
  next();
});

// Throttled activity tracking: at most one write per user every 5 minutes.
// Previously every single API request issued an UPDATE, which added a lot of load.
const lastActiveWrites = new Map();
app.use((req, res, next) => {
  if (req.user) {
    const now = Date.now();
    const last = lastActiveWrites.get(req.user) || 0;
    if (now - last > 5 * 60 * 1000) {
      lastActiveWrites.set(req.user, now);
      supabase.from('users').update({ last_active: new Date(now).toISOString() }).eq('username', req.user).then(() => {}, () => {});
      const ip = req.ip || req.socket?.remoteAddress || '';
      if (ip) supabase.from('users').update({ last_ip: ip }).eq('username', req.user).then(() => {}, () => {});
    }
  }
  next();
});

// Run migration on startup
(async () => {
  const migrate = async (sql) => {
    try { await supabaseAdmin.rpc('execute_sql', { sql }); } catch (_) {}
  };
  await migrate("ALTER TABLE bounties ADD COLUMN IF NOT EXISTS filiere TEXT DEFAULT ''");
  await migrate("ALTER TABLE bounties ADD COLUMN IF NOT EXISTS niveau TEXT DEFAULT ''");
  await migrate("ALTER TABLE bounties ADD COLUMN IF NOT EXISTS matiere TEXT DEFAULT ''");
  await migrate("ALTER TABLE comments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()");
  await migrate("ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id INTEGER");
  await migrate("CREATE TABLE IF NOT EXISTS comment_likes (comment_id INTEGER NOT NULL, username TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (comment_id, username))");
})();

// --- HELPERS ---
async function clearDocEngagement(docId) {
  const { data: rows } = await supabase.from('comments').select('id').eq('doc_id', docId);
  const ids = (rows || []).map(r => r.id).filter(id => id != null);
  for (let i = 0; i < ids.length; i += 80) {
    await supabase.from('comment_likes').delete().in('comment_id', ids.slice(i, i + 80));
  }
  await supabase.from('votes').delete().eq('doc_id', docId);
  await supabase.from('comments').delete().eq('doc_id', docId);
}

async function deleteCommentThread(commentId) {
  const { data: replies } = await supabase.from('comments').select('id').eq('parent_id', commentId);
  const ids = [Number(commentId), ...((replies || []).map(r => r.id))];
  await supabase.from('comment_likes').delete().in('comment_id', ids);
  if (replies && replies.length) await supabase.from('comments').delete().eq('parent_id', commentId);
  return supabase.from('comments').delete().eq('id', commentId);
}

async function getUserProfile(normalizedUsername) {
  if (!normalizedUsername) return null;
  const { data } = await supabase.from('users').select('*').eq('username', normalizedUsername).maybeSingle();
  return data;
}

// Fetch rows for a set of ids in chunks, using parallel requests.
// Keeps large `in()` filters from blowing past URL limits while avoiding N+1 queries.
async function selectInChunks(table, columns, column, values, chunkSize = 80) {
  if (!values || values.length === 0) return [];
  const requests = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    const slice = values.slice(i, i + chunkSize);
    requests.push(supabase.from(table).select(columns).in(column, slice));
  }
  const results = await Promise.all(requests);
  const rows = [];
  for (const r of results) if (r && r.data) rows.push(...r.data);
  return rows;
}

async function getDocumentsWithLockState(normalizedUsername, viewerProfile) {
  // Reuse the caller's profile when available to avoid a duplicate round-trip.
  const viewer = viewerProfile !== undefined ? viewerProfile : (normalizedUsername ? await getUserProfile(normalizedUsername) : null);
  const isAdmin = !!(viewer && viewer.admin === true);

  let docs = [];
  if (isAdmin) {
    // Admins see everything (including pending)
    const { data } = await supabase.from('documents').select('*').order('id', { ascending: false });
    docs = data || [];
  } else if (normalizedUsername) {
    // Non-admin logged-in users see all approved docs + their own pending docs.
    // Two simple queries are safer/faster than an interpolated `.or()` filter.
    const [approvedRes, ownRes] = await Promise.all([
      supabase.from('documents').select('*').eq('approved', true).order('id', { ascending: false }),
      supabase.from('documents').select('*').eq('author', normalizedUsername)
    ]);
    const merged = new Map();
    for (const d of (approvedRes.data || [])) merged.set(d.id, d);
    for (const d of (ownRes.data || [])) merged.set(d.id, d);
    docs = Array.from(merged.values()).sort((a, b) => String(b.id).localeCompare(String(a.id)));
  } else {
    const { data } = await supabase.from('documents').select('*').eq('approved', true).order('id', { ascending: false });
    docs = data || [];
  }
  if (docs.length === 0) return [];

  const docIds = docs.map(d => d.id);

  // One batched fetch per table instead of one comments query per document.
  const [comments, votes, unlocked] = await Promise.all([
    selectInChunks('comments', '*', 'doc_id', docIds),
    selectInChunks('votes', 'doc_id, username, direction', 'doc_id', docIds),
    normalizedUsername
      ? supabase.from('unlocked_docs').select('doc_id').eq('username', normalizedUsername).then(r => r.data || [], () => [])
      : Promise.resolve([])
  ]);

  const commentsByDoc = new Map();
  for (const c of comments) {
    let list = commentsByDoc.get(c.doc_id);
    if (!list) { list = []; commentsByDoc.set(c.doc_id, list); }
    list.push(c);
  }

  const commentIds = comments.map(c => c.id).filter(id => id != null);
  const likeRows = await selectInChunks('comment_likes', 'comment_id, username', 'comment_id', commentIds);
  const likesByComment = new Map();
  for (const row of likeRows) {
    let entry = likesByComment.get(row.comment_id);
    if (!entry) { entry = { count: 0, mine: false }; likesByComment.set(row.comment_id, entry); }
    entry.count++;
    if (normalizedUsername && row.username === normalizedUsername) entry.mine = true;
  }

  const votesByDoc = new Map();
  for (const v of votes) {
    let entry = votesByDoc.get(v.doc_id);
    if (!entry) { entry = { up: 0, down: 0, mine: null }; votesByDoc.set(v.doc_id, entry); }
    if (v.direction === 'up') entry.up++;
    else if (v.direction === 'down') entry.down++;
    if (normalizedUsername && v.username === normalizedUsername) entry.mine = v.direction;
  }

  const unlockedSet = new Set(unlocked.map(r => r.doc_id));

  const result = [];
  for (const doc of docs) {
    const rawComments = commentsByDoc.get(doc.id) || [];
    const docComments = rawComments.map(c => {
      const likes = likesByComment.get(c.id) || { count: 0, mine: false };
      return {
        id: c.id,
        user: c.user,
        text: c.text,
        rating: c.rating,
        created_at: c.created_at || null,
        parentId: c.parent_id || null,
        likeCount: likes.count,
        liked: !!likes.mine
      };
    });
    const ratings = docComments.map(c => c.rating).filter(r => r > 0);
    const avgRating = ratings.length > 0 ? (ratings.reduce((a, b) => a + b, 0) / ratings.length) : 0;
    const isAuthor = normalizedUsername && doc.author?.toLowerCase() === normalizedUsername;

    const voteEntry = votesByDoc.get(doc.id) || { up: 0, down: 0, mine: null };
    const effectiveScore = (doc.score || 0) + voteEntry.up - voteEntry.down;

    result.push({
      id: doc.id,
      subject: doc.subject,
      title: doc.title,
      author: doc.author,
      score: effectiveScore,
      userVote: voteEntry.mine,
      hasFile: !!doc.file_path,
      comments: docComments,
      locked: isAuthor ? false : !unlockedSet.has(doc.id),
      filiere: doc.filiere,
      niveau: doc.niveau,
      matiere: doc.matiere,
      type: doc.type,
      approved: doc.approved === true,
      avgRating,
      upCount: voteEntry.up,
      downCount: voteEntry.down
    });
  }
  return result;
}

async function getBounties() {
  const { data: bounties } = await supabase.from('bounties').select('*').eq('settled', false).order('id', { ascending: false });
  if (!bounties || bounties.length === 0) return [];

  // Batch all answers in one request instead of querying per bounty.
  const answers = await selectInChunks('answers', '*', 'bounty_id', bounties.map(b => b.id));
  const answersByBounty = new Map();
  for (const a of answers) {
    const mapped = { ...a, fileName: a.file_name };
    let list = answersByBounty.get(a.bounty_id);
    if (!list) { list = []; answersByBounty.set(a.bounty_id, list); }
    list.push(mapped);
  }

  return bounties.map(b => ({
    ...b,
    fileName: b.file_name,
    settled: !!b.settled,
    answers: answersByBounty.get(b.id) || []
  }));
}

// --- AUTH ---
app.post('/api/auth/register', registerLimiter, async (req, res) => {
  try {
    const { username, password, email } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password are required." });
    }

    const normalizedName = username.trim().toLowerCase();
    const { data: existing } = await supabase.from('users').select('username').eq('username', normalizedName).maybeSingle();
    if (existing) {
      return res.status(400).json({ error: "Username already registered." });
    }

    const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
    try {
      const { data: bannedIp } = await supabaseAdmin.from('banned_ips').select('ip_address').eq('ip_address', clientIp).maybeSingle();
      if (bannedIp) return res.status(403).json({ error: "Registration blocked." });
    } catch (_) { /* banned_ips table may not exist */ }

    const normalizedEmail = email ? email.trim().toLowerCase() : null;
    if (normalizedEmail) {
      const { data: emailUsers } = await supabase.from('users').select('username').eq('email', normalizedEmail);
      if (emailUsers && emailUsers.length >= 3) {
        return res.status(400).json({ error: "This email already has 3 accounts." });
      }
      const { data: bannedEmailUser } = await supabase.from('users').select('banned').eq('email', normalizedEmail).eq('banned', true).maybeSingle();
      if (bannedEmailUser) {
        return res.status(403).json({ error: "This email is blocked." });
      }
    }

    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const passwordEnc = encrypt(password);
    const { error: insertErr } = await supabase.from('users').insert({ username: normalizedName, email: normalizedEmail, password: hashedPassword, tokens: 0, uploadsCount: 0, password_enc: passwordEnc });
    if (insertErr) return res.status(500).json({ error: "Failed to create account." });

    const profile = await getUserProfile(normalizedName);
    const token = setAuthCookie(res, normalizedName, profile?.admin);
    res.json({ success: true, token, username: normalizedName });
  } catch (err) {
    console.error('Register error:', err?.message || err);
    res.status(500).json({ error: 'Registration failed.' });
  }
});

app.post('/api/auth/register-google', registerLimiter, async (req, res) => {
  const { email, username, password } = req.body;
  if (!email || !username || !password) {
    return res.status(400).json({ error: "Email, username, and password are required." });
  }
  const normalizedName = username.trim().toLowerCase();
  const normalizedEmail = email.trim().toLowerCase();

  // Check if Google email already has an account
  const { data: existingByEmail } = await supabase.from('users').select('*').ilike('email', normalizedEmail).maybeSingle();
  if (existingByEmail) {
    return res.status(400).json({ error: "This Google account is already linked to user '" + existingByEmail.username + "'. Sign in instead." });
  }

  const { data: existing } = await supabase.from('users').select('username').eq('username', normalizedName).maybeSingle();
  if (existing) return res.status(400).json({ error: "Username '" + normalizedName + "' is already taken." });

  const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
  try {
    const { data: bannedIp } = await supabaseAdmin.from('banned_ips').select('ip_address').eq('ip_address', clientIp).maybeSingle();
    if (bannedIp) return res.status(403).json({ error: "Registration blocked." });
  } catch (_) { /* banned_ips table may not exist */ }
  const { data: bannedEmailUser } = await supabase.from('users').select('banned').eq('email', normalizedEmail).eq('banned', true).maybeSingle();
  if (bannedEmailUser) {
    return res.status(403).json({ error: "This email is blocked." });
  }

  const hashedPassword = password ? await bcrypt.hash(password, BCRYPT_ROUNDS) : '';
  const passwordEnc = password ? encrypt(password) : '';
  const { error: insertErr } = await supabase.from('users').insert({ username: normalizedName, email: normalizedEmail, password: hashedPassword, tokens: 0, uploadsCount: 0, password_enc: passwordEnc });
  if (insertErr) return res.status(500).json({ error: "Failed to create account: " + insertErr.message });
  const token = setAuthCookie(res, normalizedName, false);
  res.json({ success: true, username: normalizedName, token });
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body;
  const rawInput = username.trim().toLowerCase();

  const { data: user } = await supabase.from('users').select('*').or(`username.eq.${rawInput},email.eq.${rawInput}`).maybeSingle();

  if (!user) return res.status(401).json({ error: "Invalid username/email or password." });

  let passwordMatch = false;
  try {
    passwordMatch = await bcrypt.compare(password, user.password);
  } catch {}
  if (!passwordMatch && user.password === password) {
    passwordMatch = true;
    const hashed = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await supabase.from('users').update({ password: hashed, password_enc: encrypt(password) }).eq('username', user.username);
  }
  if (passwordMatch && !user.password_enc) {
    const { error: encErr } = await supabase.from('users').update({ password_enc: encrypt(password) }).eq('username', user.username);
    if (encErr) console.error('password_enc update failed:', encErr.message);
  }
  if (!passwordMatch) return res.status(401).json({ error: "Invalid username/email or password." });

  if (user.banned) return res.status(403).json({ error: "Your account has been banned." });

  const token = setAuthCookie(res, user.username, user.admin);
  res.json({ success: true, username: user.username, token });
});

// Email verification
app.get('/api/auth/verify-email', async (req, res) => {
  try {
    const { token, username } = req.query;
    if (!token || !username) return res.send('<p>Missing verification parameters.</p>');
    const normalizedName = username.toLowerCase();
    const v = loadVerifications();
    const entry = v[normalizedName];
    if (!entry || entry.token !== token) return res.send('<p>Invalid or expired verification link.</p>');
    delete v[normalizedName];
    saveVerifications(v);
    res.send('<p>Account <strong>' + normalizedName.replace(/[&<>"]/g, function(m) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]; }) + '</strong> verified! You can now <a href="/">sign in</a>.</p>');
  } catch { res.send('<p>Verification failed. Please try again.</p>'); }
});

app.post('/api/auth/resend-verification', async (req, res) => {
  try {
    const { email, username } = req.body;
    if (!email || !username) return res.status(400).json({ error: "Email verification not available." });
    const normalizedEmail = email.toLowerCase();
    const normalizedName = username.toLowerCase();
    const token = crypto.randomBytes(32).toString('hex');
    const v = loadVerifications();
    v[normalizedName] = { token, email: normalizedEmail, createdAt: Date.now() };
    saveVerifications(v);
    const baseUrl = req.protocol + '://' + req.get('host');
    const verifyLink = baseUrl + '/api/auth/verify-email?token=' + token + '&username=' + encodeURIComponent(normalizedName);
    await sendEmail({
      to: normalizedEmail,
      subject: 'Verify your account - Anti-Tajwih',
      html: `<p>Click to verify <strong>${normalizedName}</strong>: <a href="${verifyLink}">${verifyLink}</a></p>`
    });
    res.json({ success: true });
  } catch (mailErr) {
    console.error('Resend verification error:', mailErr.message, mailErr.stack || '');
    res.status(500).json({ error: "Failed to send verification email." });
  }
});

// --- GOOGLE OAUTH ---
app.post('/api/auth/google', async (req, res) => {
  const { credential, accessToken } = req.body;
  if (!credential && !accessToken) return res.status(400).json({ error: "Google credential or access token required." });

  try {
    let googleEmail, googleName;

    if (credential) {
      const verifyResp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${credential}`);
      if (!verifyResp.ok) return res.status(401).json({ error: "Invalid Google token." });
      const payload = await verifyResp.json();
      googleEmail = payload.email;
      googleName = payload.name || googleEmail?.split('@')[0];
    } else {
      const verifyResp = await fetch(`https://www.googleapis.com/oauth2/v3/userinfo`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!verifyResp.ok) return res.status(401).json({ error: "Invalid Google token." });
      const payload = await verifyResp.json();
      googleEmail = payload.email;
      googleName = payload.name || googleEmail?.split('@')[0];
    }

    if (!googleEmail) return res.status(400).json({ error: "Google account has no email." });

    // Check if user exists
    let user = await getUserProfile(googleEmail.toLowerCase());
    if (!user) {
      let newName = googleEmail.toLowerCase();
      let { data: existing } = await supabase.from('users').select('username').eq('username', newName).maybeSingle();
      let counter = 1;
      while (existing) {
        newName = `${googleEmail.toLowerCase()}_${counter}`;
        const result = await supabase.from('users').select('username').eq('username', newName).maybeSingle();
        existing = result.data;
        counter++;
      }
      await supabase.from('users').insert({ username: newName, email: googleEmail, password: '', tokens: 0, uploadsCount: 0 });
      user = await getUserProfile(newName);
    }
    if (user.banned) return res.status(403).json({ error: "Your account has been banned." });
    const token = setAuthCookie(res, user.username, user.admin);
    res.json({ success: true, username: user.username, token });
  } catch {
    res.status(500).json({ error: "Google authentication failed." });
  }
});

// --- CHANGE USERNAME ---
app.post('/api/auth/change-username', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  const { newUsername } = req.body;
  if (!newUsername) return res.status(400).json({ error: "New username required." });
  const oldName = req.user;
  const newName = newUsername.trim().toLowerCase();
  if (oldName === newName) return res.status(400).json({ error: "New username is the same as current." });

  const { data: existing } = await supabase.from('users').select('username').eq('username', newName).maybeSingle();
  if (existing) return res.status(400).json({ error: "Username already taken." });

  const profile = await getUserProfile(oldName);
  if (!profile) return res.status(404).json({ error: "User not found." });

  // Update username in all tables
  await supabase.from('users').update({ username: newName }).eq('username', oldName);
  await supabase.from('documents').update({ author: newName }).eq('author', oldName);
  await supabase.from('unlocked_docs').update({ username: newName }).eq('username', oldName);
  await supabase.from('comments').update({ user: newName }).eq('user', oldName);
  await supabase.from('votes').update({ username: newName }).eq('username', oldName);
  await supabase.from('comment_likes').update({ username: newName }).eq('username', oldName);
  await supabase.from('bounties').update({ author: newName }).eq('author', oldName);
  await supabase.from('answers').update({ user: newName }).eq('user', oldName);

  res.json({ success: true, username: newName });
});

// --- CHANGE PASSWORD ---
app.post('/api/auth/change-password', async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  if (!currentPassword || !newPassword) return res.status(400).json({ error: "All fields required." });
  const profile = await getUserProfile(req.user);
  if (!profile) return res.status(404).json({ error: "User not found." });
  let valid = false;
  try { valid = await bcrypt.compare(currentPassword, profile.password); } catch {}
  if (!valid && profile.password === currentPassword) valid = true;
  if (!valid) return res.status(400).json({ error: "Current password is incorrect." });
  const hashed = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await supabase.from('users').update({ password: hashed, password_enc: encrypt(newPassword) }).eq('username', req.user);
  res.json({ success: true });
});

// --- AVATAR UPLOAD ---
app.post('/api/auth/avatar', upload.single('avatar'), async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  if (!req.file) return res.status(400).json({ error: "JPG file is required." });
  if (req.file.mimetype !== 'image/jpeg') return res.status(400).json({ error: "Only JPG images are allowed." });

  const normalizedName = req.user;
  const ext = 'jpg';
  const fileName = `avatar-${normalizedName}.${ext}`;
  const { error: uploadError } = await supabase.storage.from('documents').upload(fileName, req.file.buffer, { contentType: 'image/jpeg', upsert: true });
  if (uploadError) return res.status(500).json({ error: "Avatar upload failed: " + uploadError.message });

  const { data: { publicUrl } } = supabase.storage.from('documents').getPublicUrl(fileName);
  await supabase.from('users').update({ avatar_url: publicUrl }).eq('username', normalizedName);
  res.json({ success: true, avatar_url: publicUrl });
});

// --- USER PROFILE ---
app.get('/api/users/:username/profile', async (req, res) => {
  const { username } = req.params;
  const normalizedName = username.trim().toLowerCase();
  const profile = await getUserProfile(normalizedName);
  if (!profile) return res.status(404).json({ error: "User not found." });

  const isOwner = req.user && req.user === normalizedName;

  // Track visit if viewer is not the profile owner
  if (!isOwner) {
    await supabase.from('users').update({ profile_visits: (profile.profile_visits || 0) + 1 }).eq('username', normalizedName);
  }

  const viewerProfile = req.user ? await getUserProfile(req.user) : null;
  const docs = await getDocumentsWithLockState(req.user, viewerProfile);
  const userDocs = docs.filter(d => d.author?.toLowerCase() === normalizedName);

  // Stats come pre-aggregated from getDocumentsWithLockState (no extra vote query)
  let totalUpvotes = 0;
  let totalDownvotes = 0;
  const userDocIds = userDocs.map(d => d.id);
  for (const d of userDocs) {
    totalUpvotes += d.upCount || 0;
    totalDownvotes += d.downCount || 0;
  }

  // Count how many times user's docs were unlocked (bought) — one query, not one per doc
  let totalDownloads = 0;
  if (userDocIds.length > 0) {
    const unlockRows = await selectInChunks('unlocked_docs', 'doc_id', 'doc_id', userDocIds);
    const unlockCounts = new Map();
    for (const row of unlockRows) unlockCounts.set(row.doc_id, (unlockCounts.get(row.doc_id) || 0) + 1);
    for (const docId of userDocIds) totalDownloads += unlockCounts.get(docId) || 0;
  }

  res.json({
    username: profile.username,
    email: isOwner ? profile.email : undefined,
    avatar_url: profile.avatar_url,
    uploadsCount: userDocs.length,
    tokens: isOwner ? profile.tokens : undefined,
    profile_visits: (profile.profile_visits || 0) + (isOwner ? 0 : 1),
    totalUpvotes,
    totalDownvotes,
    totalDownloads,
    documents: userDocs
  });
});

// --- VAULT DATA ---
app.get('/api/vault-data', async (req, res) => {
  const normalizedName = req.user;
  const profile = normalizedName ? await getUserProfile(normalizedName) : null;

  if (profile && profile.banned) {
    return res.json({
      state: { tokens: 0, uploadsCount: 0, user: normalizedName, admin: false, banned: true },
      documents: [],
      bounties: []
    });
  }

  // Documents and bounties are independent — fetch them in parallel.
  const [docs, bounties] = await Promise.all([
    getDocumentsWithLockState(normalizedName, profile),
    getBounties()
  ]);

  // Compute user stats without per-document count queries.
  let totalUpvotes = 0, totalDownvotes = 0, totalDownloads = 0;
  const userDocIds = [];
  if (profile) {
    for (const d of docs) {
      if (d.author?.toLowerCase() === normalizedName) {
        userDocIds.push(d.id);
        totalUpvotes += d.upCount || 0;
        totalDownvotes += d.downCount || 0;
      }
    }
    if (userDocIds.length > 0) {
      const unlockRows = await selectInChunks('unlocked_docs', 'doc_id', 'doc_id', userDocIds);
      const unlockCounts = new Map();
      for (const row of unlockRows) unlockCounts.set(row.doc_id, (unlockCounts.get(row.doc_id) || 0) + 1);
      for (const docId of userDocIds) totalDownloads += unlockCounts.get(docId) || 0;
    }
  }

  // Top 3 docs by net upvotes
  const topDocs = [...docs]
    .filter(d => d.approved)
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, 3)
    .map(d => ({ id: d.id, title: d.title, author: d.author, score: d.score, subject: d.subject, matiere: d.matiere }));

  // Top 5 weekly contributors by review count
  let weeklyContributors = [];
  try {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    let { data: recentComments, error } = await supabase.from('comments').select('user, created_at').gte('created_at', weekAgo);
    if (error) {
      // created_at may not exist yet — fall back to all-time
      ({ data: recentComments } = await supabase.from('comments').select('user'));
    }
    if (recentComments && recentComments.length > 0) {
      const countMap = {};
      for (const c of recentComments) {
        if (c.user) countMap[c.user] = (countMap[c.user] || 0) + 1;
      }
      weeklyContributors = Object.entries(countMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([user, count]) => ({ user, count }));
    }
  } catch (_) { /* best-effort */ }

  res.json({
    state: {
      tokens: profile ? profile.tokens : 0,
      uploadsCount: userDocIds.length,
      user: profile ? normalizedName : null,
      admin: profile ? !!profile.admin : false,
      banned: profile ? !!profile.banned : false,
      avatar_url: profile ? profile.avatar_url : null,
      profile_visits: profile ? (profile.profile_visits || 0) : 0,
      totalUpvotes,
      totalDownvotes,
      totalDownloads
    },
    documents: docs,
    topDocs,
    topContributors: weeklyContributors,
    bounties
  });
});

// --- AI CONTENT CHECK (Groq + pdfjs-dist) ---
// Groq retired llama-3.3-70b-versatile on 2026-08-16 for free/developer tiers.
// gpt-oss-120b is Groq's recommended replacement and is free-tier production.
// Override with GROQ_MODEL if your account exposes a different model.
const GROQ_MODEL = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
const GROQ_FALLBACK_MODELS = ['openai/gpt-oss-20b'];

async function groqChat(messages, temperature = 0.1) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY is not configured');
  const models = [...new Set([GROQ_MODEL, ...GROQ_FALLBACK_MODELS])];
  let lastError = null;
  for (const model of models) {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature })
    });
    const json = await response.json().catch(() => ({}));
    if (response.ok) return { json, model };
    const message = json?.error?.message || `HTTP ${response.status}`;
    lastError = new Error(message);
    const unavailable = response.status === 404 || /does not exist|do not have access/i.test(message);
    if (!unavailable) break;
    console.error(`Groq model ${model} unavailable, trying next:`, message);
  }
  throw lastError || new Error('Groq request failed');
}

async function checkDocumentContent(pdfBuffer, metadata) {
  const key = process.env.GROQ_API_KEY;
  if (!key) {
    console.error('AI check skipped: GROQ_API_KEY not configured');
    return null;
  }
  try {
    // Extract text using pdfjs-dist
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(pdfBuffer) }).promise;
    let text = '';
    for (let i = 1; i <= Math.min(doc.numPages, 3); i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      text += content.items.map(item => item.str).join(' ') + '\n';
    }
    text = text.trim();
    if (text.length < 20) {
      return { error: `Only ${text.length} chars extracted — scanned or blank PDF?` };
    }
    const prompt = `You are a content moderator for an academic study platform. Users upload PDF documents to share educational materials.

A document was uploaded with these details:
- Subject: "${metadata.subject}"
- Filière: "${metadata.filiere || 'N/A'}"
- Level: "${metadata.niveau || 'N/A'}"
- Course: "${metadata.matiere || 'N/A'}"
- Type: "${metadata.type || 'N/A'}"
- Title: "${metadata.title}"

Here is the extracted text from the PDF:
---
${text.substring(0, 4000)}
---

IMPORTANT: The actual PDF text must match the declared metadata. Eg if someone claims "Mathematics / Exam" but the text is about cooking, sports, advertising, entertainment, or anything non-academic, reject it.

Determine if this PDF is genuinely academic/educational study material (exercises, exams, courses, notes, problem sets, corrections, formulas) AND the declared metadata accurately describes the actual content.

Reply with ONLY a JSON object:
{"isAcademic": true/false, "reason": "brief one-line explanation"}

Set isAcademic to false if content doesn't match the declared metadata or is non-academic.`;

    const { json } = await groqChat([{ role: 'user', content: prompt }], 0.1);
    const content = json?.choices?.[0]?.message?.content || '';
    if (!content) return { error: 'Groq returned empty content' };
    console.log('Groq response:', content.substring(0, 300));
    const jsonMatch = content.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { error: 'Groq did not return valid JSON. Raw: ' + content.substring(0, 200) };
  } catch (err) {
    console.error('AI check error:', err.message);
    return { error: err.message };
  }
}

// --- TEST ENDPOINT for AI key ---
app.get('/api/admin/ai-test', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const key = process.env.GROQ_API_KEY;
  if (!key) return res.json({ ok: false, error: 'GROQ_API_KEY not set on server' });
  try {
    const { json, model } = await groqChat([{ role: 'user', content: 'Reply with just the word WORKING' }], 0.1);
    const text = json?.choices?.[0]?.message?.content || '';
    res.json({ ok: text.trim() === 'WORKING', response: text, model });
  } catch (err) {
    res.json({ ok: false, error: err.message || 'API test failed' });
  }
});

// --- UPLOAD DOCUMENT (SINGLE OR MULTI) ---
app.post('/api/documents/upload', upload.any(), async (req, res) => {
  const { title, subject, filiere, niveau, matiere, type } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });

  const normalizedName = req.user;
  const profile = await getUserProfile(normalizedName);
  if (!profile) return res.status(404).json({ error: "User not found." });

  const files = req.files && req.files.length > 0 ? req.files : (req.file ? [req.file] : []);
  if (files.length === 0) return res.status(400).json({ error: "PDF file is required." });

  let totalTokensEarned = 0;
  let successCount = 0;
  let approvedCount = 0;
  let pendingCount = 0;
  const errors = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const docTitle = files.length > 1 ? `${title || 'Document'} (${i + 1})` : (title || 'Document');

    if (file.buffer.slice(0, 5).toString() !== '%PDF-') {
      errors.push(`${file.originalname || 'File'}: Only PDF files are allowed.`);
      continue;
    }

    const fileHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const { data: existing } = await supabase.from('documents').select('id').eq('file_hash', fileHash).eq('author', normalizedName).maybeSingle();
    if (existing) {
      errors.push(`${file.originalname || 'File'}: Duplicate file detected.`);
      continue;
    }

    const fileName = `doc-${Date.now()}-${i}.pdf`;
    const { error: uploadError } = await supabase.storage.from('documents').upload(fileName, file.buffer, { contentType: 'application/pdf', upsert: true });
    if (uploadError) {
      errors.push(`${file.originalname || 'File'}: Upload failed - ${uploadError.message}`);
      continue;
    }

    const { data: { publicUrl } } = supabase.storage.from('documents').getPublicUrl(fileName);
    const docId = `doc-${Date.now()}-${i}`;

    let aiResult = null;
    let approved = false;
    let rejectionReason = null;
    let aiError = null;

    if (file.size <= 5 * 1024 * 1024) {
      try {
        aiResult = await checkDocumentContent(file.buffer, { subject, filiere, niveau, matiere, type, title: docTitle });
        if (aiResult) {
          if (aiResult.error) aiError = aiResult.error;
          else if (aiResult.isAcademic === true) approved = true;
          else rejectionReason = aiResult.reason || 'Content not recognized as academic study material.';
        }
      } catch (err) {
        aiError = err.message;
      }
    }

    if (rejectionReason) {
      await supabase.storage.from('documents').remove([fileName]).catch(() => {});
      errors.push(`${file.originalname || 'File'}: ${rejectionReason}`);
      continue;
    }

    // An AI outage or misconfiguration must not delete the user's upload.
    // Store it unapproved so an admin can review it manually.
    if (aiError) {
      console.error(`AI check failed for ${file.originalname || fileName}: ${aiError} — queued for manual review`);
    }

    const { error: insertErr } = await supabase.from('documents').insert({
      id: docId,
      subject,
      title: docTitle,
      author: normalizedName,
      score: 0,
      file_path: publicUrl,
      file_hash: fileHash,
      filiere,
      niveau,
      matiere,
      type,
      approved
    });

    if (insertErr) {
      await supabase.storage.from('documents').remove([fileName]).catch(() => {});
      errors.push(`${file.originalname || 'File'}: Failed to save - ${insertErr.message}`);
      continue;
    }

    successCount++;
    if (approved) {
      approvedCount++;
      totalTokensEarned += 5;
    } else {
      pendingCount++;
    }
  }

  if (successCount === 0) {
    return res.status(400).json({ error: errors.join(' | ') || "No valid files were uploaded." });
  }

  const currentProfile = await getUserProfile(normalizedName);
  await supabase.from('users').update({
    tokens: currentProfile.tokens + totalTokensEarned,
    uploadsCount: currentProfile.uploadsCount + successCount
  }).eq('username', normalizedName);

  broadcast('data_changed', { type: 'document_uploaded', count: successCount, author: normalizedName });

  const updatedProfile = await getUserProfile(normalizedName);
  res.json({
    success: true,
    count: successCount,
    tokens: updatedProfile.tokens,
    uploadsCount: updatedProfile.uploadsCount,
    documents: await getDocumentsWithLockState(normalizedName),
    pending: pendingCount > 0,
    approved: approvedCount > 0,
  });
});

// --- DOWNLOAD DOCUMENT ---
// --- DOCUMENT PREVIEW (first pages) ---
const PREVIEW_PAGE_COUNT = 2;
const PREVIEW_VERSION = 3;
const PREVIEW_WIDTH = 1600;
const PREVIEW_CROP = 0.72;
const PREVIEW_JPEG_QUALITY = 0.93;
const PREVIEW_MIME = 'image/webp';
const PREVIEW_CACHE_MAX = 60;
const PREVIEW_CACHE_TTL = 6 * 60 * 60 * 1000;
const PDF_STANDARD_FONTS = path.join(__dirname, 'node_modules', 'pdfjs-dist', 'standard_fonts') + path.sep;
const PDF_CMAPS = path.join(__dirname, 'node_modules', 'pdfjs-dist', 'cmaps') + path.sep;
const previewCache = new Map();
const previewJobs = new Map();
const previewQueue = [];
let previewActive = 0;

// Rendering is CPU heavy, so cap how many PDFs we rasterise at once.
function runPreviewLimited(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      previewActive++;
      task().then(resolve, reject).finally(() => {
        previewActive--;
        const next = previewQueue.shift();
        if (next) next();
      });
    };
    if (previewActive < 2) start();
    else previewQueue.push(start);
  });
}

function drawPreviewWatermark(ctx, width, height) {
  ctx.save();
  ctx.globalAlpha = 0.05;
  ctx.fillStyle = '#455f52';
  ctx.font = `700 ${Math.max(14, Math.round(width / 26))}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.translate(width / 2, height / 2);
  ctx.rotate(-Math.PI / 6);
  ctx.fillText('APERÇU · ANTI-TAJWIH', 0, 0);
  ctx.restore();
}

async function renderDocumentPreview(docId, filePath) {
  const cacheKey = `${docId}:${PREVIEW_VERSION}`;
  const cached = previewCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PREVIEW_CACHE_TTL) return cached.data;
  previewCache.delete(cacheKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let bytes;
  try {
    const response = await fetch(filePath, { signal: controller.signal });
    if (!response.ok) throw new Error(`fetch ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 40 * 1024 * 1024) throw new Error('file too large');
    if (buffer.subarray(0, 5).toString() !== '%PDF-') throw new Error('not a pdf');
    bytes = new Uint8Array(buffer);
  } finally {
    clearTimeout(timer);
  }

  const pdf = await pdfjsLib.getDocument({
    data: bytes,
    standardFontDataUrl: PDF_STANDARD_FONTS,
    cMapUrl: PDF_CMAPS,
    cMapPacked: true,
    isEvalSupported: false
  }).promise;

  const pageCount = pdf.numPages || 0;
  const pages = [];
  try {
    const total = Math.min(PREVIEW_PAGE_COUNT, pageCount);
    for (let n = 1; n <= total; n++) {
      const page = await pdf.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: PREVIEW_WIDTH / base.width });
      const full = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
      const fullCtx = full.getContext('2d');
      fullCtx.fillStyle = '#ffffff';
      fullCtx.fillRect(0, 0, full.width, full.height);
      await page.render({ canvasContext: fullCtx, viewport }).promise;
      page.cleanup();

      // Keep only the top of each page: enough to tease, light enough to ship.
      const cropHeight = Math.max(1, Math.round(full.height * PREVIEW_CROP));
      const shot = createCanvas(full.width, cropHeight);
      const shotCtx = shot.getContext('2d');
      shotCtx.drawImage(full, 0, 0, full.width, cropHeight, 0, 0, full.width, cropHeight);
      drawPreviewWatermark(shotCtx, shot.width, shot.height);
      pages.push(shot.toBuffer(PREVIEW_MIME, PREVIEW_JPEG_QUALITY).toString('base64'));
    }
  } finally {
    await pdf.destroy().catch(() => {});
  }

  const data = { pageCount, pages, mime: PREVIEW_MIME };
  previewCache.set(cacheKey, { data, at: Date.now() });
  while (previewCache.size > PREVIEW_CACHE_MAX) {
    previewCache.delete(previewCache.keys().next().value);
  }
  return data;
}

function getDocumentPreview(docId, filePath) {
  const jobKey = `${docId}:${PREVIEW_VERSION}`;
  if (previewJobs.has(jobKey)) return previewJobs.get(jobKey);
  const job = runPreviewLimited(() => renderDocumentPreview(docId, filePath))
    .finally(() => previewJobs.delete(jobKey));
  previewJobs.set(jobKey, job);
  return job;
}

app.get('/api/documents/:docId/preview', async (req, res) => {
  const { docId } = req.params;
  try {
    const { data: doc, error } = await supabase
      .from('documents')
      .select('id, file_path, approved, author')
      .eq('id', docId)
      .maybeSingle();
    if (error) return res.status(500).json({ error: 'Preview lookup failed.' });
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    if (!doc.file_path) return res.status(404).json({ error: 'No file attached.' });
    // Pending documents stay private to their uploader.
    if (doc.approved !== true && doc.author?.toLowerCase() !== (req.user || '').toLowerCase()) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    const preview = await getDocumentPreview(docId, doc.file_path);
    res.set('Cache-Control', 'public, max-age=21600');
    return res.json(preview);
  } catch (err) {
    console.error('Document preview failed:', docId, err && err.message);
    return res.status(502).json({ error: 'Preview unavailable.' });
  }
});

// --- DOWNLOAD DOCUMENT ---
app.get('/api/documents/download/:docId', async (req, res) => {
  const { docId } = req.params;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });

  const normalizedName = req.user;
  const { data: doc } = await supabase.from('documents').select('*').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });

  const isAuthor = doc.author?.toLowerCase() === normalizedName;
  const { data: hasUnlocked } = await supabase.from('unlocked_docs').select('doc_id').eq('username', normalizedName).eq('doc_id', docId).maybeSingle();
  const { data: viewerProfile } = await supabase.from('users').select('admin').eq('username', normalizedName).maybeSingle();
  const isAdmin = viewerProfile && viewerProfile.admin === true;

  if (!isAuthor && !hasUnlocked && !isAdmin) {
    return res.status(403).json({ error: "You must unlock this document first." });
  }

  if (!doc.file_path) {
    return res.status(404).json({ error: "No file attached." });
  }

  // doc.file_path is the Supabase public URL — redirect the client
  res.redirect(doc.file_path);
});

// --- DELETE DOCUMENT ---
app.delete('/api/documents/delete/:docId', async (req, res) => {
  const { docId } = req.params;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });

  const normalizedName = req.user;
  const { data: doc } = await supabase.from('documents').select('*').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });
  if (doc.author?.toLowerCase() !== normalizedName) return res.status(403).json({ error: "Only the author can delete this document." });

  const fileName = doc.file_path?.split('/').pop();
  if (fileName) {
    await supabase.storage.from('documents').remove([fileName]);
  }

  await clearDocEngagement(docId);
  await supabase.from('unlocked_docs').delete().eq('doc_id', docId);
  await supabase.from('documents').delete().eq('id', docId);

  const { data: profile } = await supabase.from('users').select('tokens, uploadsCount').eq('username', normalizedName).maybeSingle();
  if (profile) {
    await supabase.from('users').update({
      tokens: profile.tokens - 5,
      uploadsCount: Math.max(0, profile.uploadsCount - 1)
    }).eq('username', normalizedName);
  }

  const updatedProfile = await getUserProfile(normalizedName);
  res.json({ success: true, tokens: updatedProfile ? updatedProfile.tokens : 0, documents: await getDocumentsWithLockState(normalizedName) });
});

// --- UNLOCK DOCUMENT ---
app.post('/api/documents/unlock', async (req, res) => {
  const { docId } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });

  const normalizedName = req.user;
  const profile = await getUserProfile(normalizedName);
  if (!profile) return res.status(404).json({ error: "User not found." });
  if (profile.tokens < 1) return res.status(400).json({ error: "Insufficient tokens." });

  const { data: alreadyUnlocked } = await supabase.from('unlocked_docs').select('doc_id').eq('username', normalizedName).eq('doc_id', docId).maybeSingle();
  if (!alreadyUnlocked) {
    await supabase.from('users').update({ tokens: profile.tokens - 1 }).eq('username', normalizedName);
    await supabase.from('unlocked_docs').insert({ username: normalizedName, doc_id: docId });
  }

  const updatedProfile = await getUserProfile(normalizedName);
  res.json({ success: true, tokens: updatedProfile.tokens, documents: await getDocumentsWithLockState(normalizedName) });
});

// --- COMMENT (thread: many comments, replies, edit, delete) ---
app.post('/api/documents/comment', async (req, res) => {
  const { docId, text, parentId, commentId } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  if (!docId) return res.status(400).json({ error: "docId required." });
  const body = String(text || '').trim().slice(0, 1000);
  if (!body) return res.status(400).json({ error: "Comment text required." });

  const { data: doc } = await supabase.from('documents').select('id').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });

  if (commentId) {
    const { data: existing } = await supabase.from('comments').select('id, user').eq('id', commentId).eq('doc_id', docId).maybeSingle();
    if (!existing) return res.status(404).json({ error: "Comment not found." });
    if (existing.user !== req.user && !req.isAdmin) return res.status(403).json({ error: "You can only edit your own comment." });
    const { error: updErr } = await supabase.from('comments').update({ text: body }).eq('id', existing.id);
    if (updErr) return res.status(500).json({ error: "Failed to update comment." });
  } else {
    let parent_id = null;
    if (parentId) {
      const { data: parent } = await supabase.from('comments').select('id, doc_id, parent_id').eq('id', parentId).maybeSingle();
      if (!parent || String(parent.doc_id) !== String(docId)) return res.status(400).json({ error: "Reply target not found." });
      parent_id = parent.parent_id || parent.id;
    }
    const row = { doc_id: docId, user: req.user, text: body, rating: 0 };
    if (parent_id) row.parent_id = parent_id;
    const { error: insErr } = await supabase.from('comments').insert(row);
    if (insErr) return res.status(500).json({ error: "Failed to save comment." });
  }

  res.json({ success: true, documents: await getDocumentsWithLockState(req.user) });
});

app.delete('/api/documents/comment', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  const { commentId } = req.query;
  if (!commentId) return res.status(400).json({ error: "commentId required." });

  const { data: existing } = await supabase.from('comments').select('id, user').eq('id', commentId).maybeSingle();
  if (!existing) return res.status(404).json({ error: "Comment not found." });
  if (existing.user !== req.user && !req.isAdmin) return res.status(403).json({ error: "You can only delete your own comment." });

  const { error: delErr } = await deleteCommentThread(existing.id);
  if (delErr) return res.status(500).json({ error: "Failed to delete comment." });

  res.json({ success: true, documents: await getDocumentsWithLockState(req.user) });
});

app.post('/api/documents/comment/like', async (req, res) => {
  const { commentId } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  if (!commentId) return res.status(400).json({ error: "commentId required." });

  const { data: existingComment } = await supabase.from('comments').select('id').eq('id', commentId).maybeSingle();
  if (!existingComment) return res.status(404).json({ error: "Comment not found." });

  const { data: existingLike } = await supabase.from('comment_likes').select('comment_id').eq('comment_id', commentId).eq('username', req.user).maybeSingle();
  if (existingLike) {
    await supabase.from('comment_likes').delete().eq('comment_id', commentId).eq('username', req.user);
  } else {
    const { error } = await supabase.from('comment_likes').insert({ comment_id: commentId, username: req.user });
    if (error) return res.status(500).json({ error: "Failed to like comment." });
  }

  res.json({ success: true, documents: await getDocumentsWithLockState(req.user) });
});

// --- VOTE ---
app.post('/api/documents/vote', async (req, res) => {
  const { docId, direction } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });

  const normalizedName = req.user;

  if (direction === null) {
    await supabase.from('votes').delete().eq('doc_id', docId).eq('username', normalizedName);
  } else if (direction === 'up' || direction === 'down') {
    await supabase.from('votes').upsert({ doc_id: docId, username: normalizedName, direction }, { onConflict: 'doc_id, username' });
  }

  res.json({ success: true, documents: await getDocumentsWithLockState(normalizedName) });
});

// --- CREATE BOUNTY ---
app.post('/api/bounties/create', bountyLimiter, async (req, res) => {
  const { title, subject, desc, fileName, type, filiere, niveau, matiere } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  const normalizedName = req.user;
  const profile = await getUserProfile(normalizedName);
  if (!profile) return res.status(404).json({ error: "User not found." });
  if (profile.tokens < 3) return res.status(400).json({ error: "Insufficient tokens." });

  // AI check the bounty content
  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey) {
    const aiPrompt = `You are a moderator for an academic study platform. A user posted a ${type === 'course' ? 'course material request' : 'help request'} with:
- Subject: "${subject}"
- Title: "${title}"
- Description: "${desc || 'N/A'}"

Determine if this is a legitimate academic request. Reject if it's spam, advertising, harassment, off-topic, or non-academic.
Reply with ONLY a JSON object: {"isAcademic": true/false, "reason": "brief one-line explanation"}`;

    try {
      const { json: groqJson } = await groqChat([{ role: 'user', content: aiPrompt }], 0.1);
      const content = groqJson?.choices?.[0]?.message?.content || '';
      const jsonMatch = content.match(/\{.*\}/s);
      if (jsonMatch) {
        const aiResult = JSON.parse(jsonMatch[0]);
        if (aiResult.isAcademic === false) {
          return res.status(400).json({ error: 'Request rejected: ' + (aiResult.reason || 'Not academic.') });
        }
      }
    } catch (e) {
      console.error('Bounty AI check error:', e.message);
    }
  }

  await supabase.from('users').update({ tokens: profile.tokens - 3 }).eq('username', normalizedName);

  const prefix = type === 'course' ? 'course' : 'bounty';
  const bountyId = `${prefix}-${Date.now()}`;
  const { error: insertErr } = await supabase.from('bounties').insert({ id: bountyId, subject, title, desc: desc || '', file_name: fileName || '', author: normalizedName, filiere: filiere || '', niveau: niveau || '', matiere: matiere || '', settled: false });
  if (insertErr) {
    console.error('bounty insert error:', insertErr);
    await supabase.from('users').update({ tokens: profile.tokens }).eq('username', normalizedName);
    return res.status(500).json({ error: 'Failed to create bounty: ' + insertErr.message });
  }

  const updatedProfile = await getUserProfile(normalizedName);
  res.json({ success: true, tokens: updatedProfile.tokens, bounties: await getBounties() });
});

// --- FULFILL BOUNTY (submit answer, no tokens yet) ---
app.post('/api/bounties/fulfill', upload.single('file'), async (req, res) => {
  const { bountyId, text } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  const normalizedName = req.user;

  const { data: bounty } = await supabase.from('bounties').select('id, settled').eq('id', bountyId).maybeSingle();
  if (!bounty) return res.status(404).json({ error: "Bounty not found." });
  if (bounty.settled) return res.status(400).json({ error: "This bounty is already settled." });

  let fileUrl = 'Solution_Breakdown.pdf';
  if (req.file) {
    const fileName = `answer-${Date.now()}.pdf`;
    const { error: uploadError } = await supabase.storage.from('documents').upload(fileName, req.file.buffer, { contentType: 'application/pdf', upsert: true });
    if (!uploadError) {
      const { data: { publicUrl } } = supabase.storage.from('documents').getPublicUrl(fileName);
      fileUrl = publicUrl;
    }
  }

  await supabase.from('answers').insert({ bounty_id: bountyId, user: normalizedName, text, file_name: fileUrl });

  const profile = await getUserProfile(normalizedName);
  res.json({ success: true, tokens: profile ? profile.tokens : 0, bounties: await getBounties() });
});

// --- ACCEPT ANSWER (author picks winner, +3 tokens to answerer) ---
app.post('/api/bounties/accept', async (req, res) => {
  try {
    const { bountyId, answerId } = req.body;
    if (!req.user) return res.status(401).json({ error: "Authentication required." });
    const normalizedName = req.user;

    const { data: bounty } = await supabase.from('bounties').select('*').eq('id', bountyId).maybeSingle();
    if (!bounty) return res.status(404).json({ error: "Bounty not found." });
    if (bounty.author.toLowerCase() !== normalizedName) return res.status(403).json({ error: "Only the bounty author can accept an answer." });
    if (bounty.settled) return res.status(400).json({ error: "Bounty already settled." });

    const { data: answer } = await supabase.from('answers').select('*').eq('id', answerId).eq('bounty_id', bountyId).maybeSingle();
    if (!answer) return res.status(404).json({ error: "Answer not found." });

    const answererProfile = await getUserProfile(answer.user.toLowerCase());
    if (answererProfile) {
      await supabase.from('users').update({ tokens: answererProfile.tokens + 3 }).eq('username', answer.user.toLowerCase());
    }

    await supabase.from('bounties').update({ settled: true }).eq('id', bountyId);
    await supabase.from('answers').update({ winner: true }).eq('id', answerId);

    const profile = await getUserProfile(normalizedName);
    res.json({ success: true, tokens: profile ? profile.tokens : 0, bounties: await getBounties() });
  } catch (err) {
    console.error('Accept error:', err.message);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// --- DELETE BOUNTY (author or admin) ---
app.post('/api/bounties/delete', async (req, res) => {
  const { bountyId } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  const normalizedName = req.user;
  const { data: bounty } = await supabase.from('bounties').select('*').eq('id', bountyId).maybeSingle();
  if (!bounty) return res.status(404).json({ error: "Bounty not found." });
  const profile = await getUserProfile(normalizedName);
  if (bounty.author.toLowerCase() !== normalizedName && !profile?.admin) return res.status(403).json({ error: "Only the author or admin can delete." });
  await supabase.from('answers').delete().eq('bounty_id', bountyId);
  await supabase.from('bounties').delete().eq('id', bountyId);
  res.json({ success: true, bounties: await getBounties() });
});

// --- REPORT BOUNTY ---
app.post('/api/bounties/report', async (req, res) => {
  const { bountyId, reason, customReview } = req.body;
  if (!req.user) return res.status(401).json({ error: "Authentication required." });
  const normalizedName = req.user;
  const { data: bounty } = await supabase.from('bounties').select('id, author').eq('id', bountyId).maybeSingle();
  if (!bounty) return res.status(404).json({ error: "Bounty not found." });
  if (bounty.author.toLowerCase() === normalizedName) return res.status(400).json({ error: "You cannot report your own bounty." });
  try {
    const { data: existing } = await supabase.from('bounty_reports').select('id').eq('bounty_id', bountyId).eq('user_id', normalizedName).maybeSingle();
    if (existing) return res.status(400).json({ error: "You have already reported this bounty." });
    await supabase.from('bounty_reports').insert({ bounty_id: bountyId, user_id: normalizedName, reason: reason || '', custom_review: customReview || '' });
  } catch (_) {
    // table may not exist yet
  }
  res.json({ success: true });
});

// --- ADMIN ROUTES ---
app.get('/api/admin/users', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const [{ data: users }, { data: docs }, { data: openBounties }] = await Promise.all([
    supabase.from('users').select('*').order('username'),
    supabase.from('documents').select('author'),
    supabase.from('bounties').select('author').eq('settled', false)
  ]);
  const docCounts = {};
  for (const d of docs || []) { if (d.author) docCounts[d.author] = (docCounts[d.author] || 0) + 1; }
  const bountyCounts = {};
  for (const b of openBounties || []) { if (b.author) bountyCounts[b.author] = (bountyCounts[b.author] || 0) + 1; }
  res.json((users || []).map(u => ({
    ...u,
    uploadsCount: docCounts[u.username] || 0,
    bountiesCount: bountyCounts[u.username] || 0
  })));
});

app.get('/api/admin/stats', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const [usersRes, docsRes, bountiesRes] = await Promise.all([
    supabase.from('users').select('*', { count: 'exact', head: true }),
    supabase.from('documents').select('*', { count: 'exact', head: true }),
    supabase.from('bounties').select('*', { count: 'exact', head: true }).eq('settled', false)
  ]);
  res.json({ totalUsers: usersRes.count, totalDocs: docsRes.count, totalBounties: bountiesRes.count });
});

app.get('/api/admin/online-count', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { count } = await supabase.from('users').select('*', { count: 'exact', head: true }).gte('last_active', thirtyMinAgo);
  res.json({ online: count || 0 });
});

app.get('/api/admin/pending-docs', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { data: docs } = await supabase.from('documents').select('*').eq('approved', false).order('id', { ascending: false });
  res.json(docs || []);
});

app.post('/api/admin/documents/:docId/approve', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { docId } = req.params;
  const { data: doc } = await supabase.from('documents').select('*').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });
  if (doc.approved) return res.status(400).json({ error: "Already approved." });
  await supabase.from('documents').update({ approved: true }).eq('id', docId);
  const authorName = doc.author?.toLowerCase();
  if (authorName) {
    const { data: authorProfile } = await supabase.from('users').select('tokens').eq('username', authorName).maybeSingle();
    if (authorProfile) {
      await supabase.from('users').update({ tokens: authorProfile.tokens + 5 }).eq('username', authorName);
    }
  }
  res.json({ success: true });
});

app.delete('/api/admin/documents/:docId', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { docId } = req.params;
  const { data: doc } = await supabase.from('documents').select('*').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });
  const fileName = doc.file_path?.split('/').pop();
  if (fileName) await supabase.storage.from('documents').remove([fileName]);
  await clearDocEngagement(docId);
  await supabase.from('unlocked_docs').delete().eq('doc_id', docId);
  await supabase.from('documents').delete().eq('id', docId);
  const authorName = doc.author?.toLowerCase();
  if (authorName) {
    const { data: authorProfile } = await supabase.from('users').select('uploadsCount').eq('username', authorName).maybeSingle();
    if (authorProfile) {
      await supabase.from('users').update({ uploadsCount: Math.max(0, authorProfile.uploadsCount - 1) }).eq('username', authorName);
    }
  }
  res.json({ success: true });
});

app.delete('/api/admin/bounties/:bountyId', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { bountyId } = req.params;
  await supabase.from('answers').delete().eq('bounty_id', bountyId);
  await supabase.from('bounties').delete().eq('id', bountyId);
  res.json({ success: true, bounties: await getBounties() });
});

app.post('/api/admin/users/tokens', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { targetUser, amount } = req.body;
  if (!targetUser || amount === undefined) return res.status(400).json({ error: "targetUser and amount required." });
  const profile = await getUserProfile(targetUser.trim().toLowerCase());
  if (!profile) return res.status(404).json({ error: "User not found." });
  await supabase.from('users').update({ tokens: profile.tokens + amount }).eq('username', targetUser.trim().toLowerCase());
  res.json({ success: true, newBalance: profile.tokens + amount });
});

app.post('/api/admin/users/ban', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { targetUser, banned } = req.body;
  if (!targetUser) return res.status(400).json({ error: "targetUser required." });
  const profile = await getUserProfile(targetUser.trim().toLowerCase());
  if (!profile) return res.status(404).json({ error: "User not found." });
  if (profile.admin) return res.status(400).json({ error: "Cannot ban another admin." });
  await supabase.from('users').update({ banned: !!banned }).eq('username', targetUser.trim().toLowerCase());
  if (banned) {
    try {
      const { data: user } = await supabase.from('users').select('last_ip').eq('username', targetUser.trim().toLowerCase()).maybeSingle();
      if (user?.last_ip) {
        await supabaseAdmin.from('banned_ips').upsert({ ip_address: user.last_ip }, { onConflict: 'ip_address' }).catch(() => {});
      }
    } catch (_) { /* banned_ips or last_ip column may not exist */ }
  }
  res.json({ success: true, banned: !!banned });
});

app.post('/api/admin/users/password', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { targetUser } = req.body;
  if (!targetUser) return res.status(400).json({ error: "targetUser required." });
  const { data: user, error: qErr } = await supabase.from('users').select('*').eq('username', targetUser.trim().toLowerCase()).maybeSingle();
  if (qErr) { console.error('Password query error:', qErr); return res.json({ password: 'Query error: ' + qErr.message }); }
  if (!user) return res.json({ password: 'User not found' });
  const hasEncColumn = 'password_enc' in user;
  if (!hasEncColumn) return res.json({ password: "password_enc column missing from users table — run: ALTER TABLE users ADD COLUMN password_enc TEXT DEFAULT ''" });
  if (user.password_enc) {
    try { return res.json({ password: decrypt(user.password_enc) }); }
    catch (e) { return res.json({ password: 'Decryption failed: ' + e.message }); }
  }
  if (user.password && !user.password.startsWith('$2b$')) {
    return res.json({ password: user.password });
  }
  res.json({ password: 'Unavailable (registered before encryption was added)' });
});

app.post('/api/admin/users/cleanup', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { dryRun } = req.body;
  const { data: users, error } = await supabase.from('users').select('*');
  if (error) return res.status(500).json({ error: error.message });
  if (!users || users.length === 0) return res.json({ success: true, message: 'No users found' });
  const toDelete = users.filter(u => !u.admin && !u.flagged);
  let deleted = 0;
  let preview = [];
  for (const u of toDelete) {
    const { count } = await supabase.from('documents').select('*', { count: 'exact', head: true }).eq('author', u.username);
    if (!count || count === 0) {
      preview.push(u.username);
      if (!dryRun) {
        console.log('Deleting user:', u.username);
        await supabaseAdmin.from('votes').delete().eq('username', u.username);
        await supabaseAdmin.from('bounties').delete().eq('author', u.username);
        const { error: delErr } = await supabaseAdmin.from('users').delete().eq('username', u.username);
        if (delErr) console.error('Failed to delete', u.username, delErr.message);
        else { deleted++; console.log('Deleted:', u.username); }
      }
    }
  }
  if (dryRun) res.json({ success: true, dryRun: true, wouldDelete: preview.length, preview });
  else res.json({ success: true, deleted });
});

app.delete('/api/admin/users/:username/documents', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { username } = req.params;
  const { data: docs } = await supabase.from('documents').select('id, file_path').eq('author', username);
  for (const doc of docs || []) {
    const fileName = doc.file_path?.split('/').pop();
    if (fileName) await supabase.storage.from('documents').remove([fileName]);
    await clearDocEngagement(doc.id);
    await supabase.from('unlocked_docs').delete().eq('doc_id', doc.id);
  }
  await supabase.from('documents').delete().eq('author', username);
  await supabase.from('users').update({ uploadsCount: 0 }).eq('username', username);
  const { count: totalDocs } = await supabase.from('documents').select('*', { count: 'exact', head: true });
  const { count: totalUsers } = await supabase.from('users').select('*', { count: 'exact', head: true });
  const { count: totalBounties } = await supabase.from('bounties').select('*', { count: 'exact', head: true }).eq('settled', false);
  res.json({ success: true, deleted: docs?.length || 0, totalDocs, totalUsers, totalBounties });
});

// --- ADMIN DELETE USER ACCOUNT ---
app.post('/api/admin/users/delete', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { targetUser } = req.body;
  if (!targetUser) return res.status(400).json({ error: "Target user required." });
  const { data: profile } = await supabase.from('users').select('*').eq('username', targetUser).maybeSingle();
  if (!profile) return res.status(404).json({ error: "User not found." });
  if (profile.admin) return res.status(400).json({ error: "Cannot delete admin accounts." });
  const { data: docs } = await supabase.from('documents').select('id, file_path').eq('author', targetUser);
  for (const doc of docs || []) {
    const fileName = doc.file_path?.split('/').pop();
    if (fileName) await supabase.storage.from('documents').remove([fileName]);
    await clearDocEngagement(doc.id);
    await supabase.from('unlocked_docs').delete().eq('doc_id', doc.id);
  }
  await supabase.from('documents').delete().eq('author', targetUser);
  await supabase.from('votes').delete().eq('username', targetUser);
  await supabase.from('comment_likes').delete().eq('username', targetUser);
  await supabase.from('comments').delete().eq('user', targetUser);
  await supabase.from('bounties').delete().eq('author', targetUser);
  await supabase.from('answers').delete().eq('user', targetUser);
  await supabase.from('users').delete().eq('username', targetUser);
  res.json({ success: true });
});

// --- REPORTING SYSTEM ---
app.post('/api/documents/report', async (req, res) => {
  const { docId, user, reason, customReview } = req.body;
  if (!user) return res.status(401).json({ error: "Authentication required." });
  if (!docId || !reason) return res.status(400).json({ error: "docId and reason required." });

  const normalizedName = user.trim().toLowerCase();

  // Check user unlocked this doc
  const { data: unlock } = await supabase.from('unlocked_docs').select('doc_id').eq('username', normalizedName).eq('doc_id', docId).maybeSingle();
  if (!unlock) return res.status(403).json({ error: "You can only report documents you have unlocked." });

  // Check doc exists
  const { data: doc } = await supabase.from('documents').select('author').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });
  if (doc.author === normalizedName) return res.status(400).json({ error: "You cannot report your own document." });

  // Check if user already reported this doc
  const { data: existing } = await supabase.from('reports').select('id').eq('document_id', docId).eq('user_id', normalizedName).maybeSingle();
  if (existing) return res.status(400).json({ error: "You have already reported this document." });

  await supabase.from('reports').insert({
    document_id: docId,
    user_id: normalizedName,
    reason,
    custom_review: customReview || ''
  });

  res.json({ success: true });
});

app.get('/api/admin/flagged-docs', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  // Get doc IDs with >= 5 reports, grouped
  const { data: reportCounts } = await supabase.from('reports').select('document_id');
  if (!reportCounts) return res.json([]);
  const counts = {};
  reportCounts.forEach(r => { counts[r.document_id] = (counts[r.document_id] || 0) + 1; });
  const flaggedIds = Object.keys(counts).filter(id => counts[id] >= 5);
  if (flaggedIds.length === 0) return res.json([]);

  const { data: docs } = await supabase.from('documents').select('*').in('id', flaggedIds);
  const flagged = (docs || []).map(d => ({
    ...d,
    reportCount: counts[d.id],
    reports: reportCounts.filter(r => r.document_id === d.id).length
  }));
  res.json(flagged);
});

app.get('/api/admin/flagged-authors', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  // Get docs with >= 5 reports
  const { data: reportCounts } = await supabase.from('reports').select('document_id');
  if (!reportCounts) return res.json([]);
  const counts = {};
  reportCounts.forEach(r => { counts[r.document_id] = (counts[r.document_id] || 0) + 1; });
  const flaggedIds = Object.keys(counts).filter(id => counts[id] >= 5);
  if (flaggedIds.length === 0) return res.json([]);

  const { data: flaggedDocs } = await supabase.from('documents').select('*').in('id', flaggedIds);
  const authorCounts = {};
  (flaggedDocs || []).forEach(d => {
    const a = d.author?.toLowerCase();
    if (a) authorCounts[a] = (authorCounts[a] || 0) + 1;
  });
  const flaggedAuthors = Object.keys(authorCounts).filter(a => authorCounts[a] >= 3);
  if (flaggedAuthors.length === 0) return res.json([]);

  const { data: users } = await supabase.from('users').select('*').in('username', flaggedAuthors);
  res.json((users || []).map(u => ({
    username: u.username,
    tokens: u.tokens,
    banned: u.banned,
    flaggedDocCount: authorCounts[u.username]
  })));
});

app.post('/api/admin/flagged-docs/:docId/resolve', async (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin access required." });
  const { docId } = req.params;

  const { data: doc } = await supabase.from('documents').select('*').eq('id', docId).maybeSingle();
  if (!doc) return res.status(404).json({ error: "Document not found." });

  const authorName = doc.author?.toLowerCase();

  // Charge author 7 tokens (clamp to 0)
  if (authorName) {
    const { data: authorProfile } = await supabase.from('users').select('tokens').eq('username', authorName).maybeSingle();
    if (authorProfile) {
      const newTokens = Math.max(0, authorProfile.tokens - 7);
      await supabase.from('users').update({ tokens: newTokens }).eq('username', authorName);
    }
  }

  // Refund 1 token to each unlocker (excluding the author)
  const { data: unlockers } = await supabase.from('unlocked_docs').select('username').eq('doc_id', docId);
  for (const u of unlockers || []) {
    if (u.username !== authorName) {
      const { data: prof } = await supabase.from('users').select('tokens').eq('username', u.username).maybeSingle();
      if (prof) {
        await supabase.from('users').update({ tokens: prof.tokens + 1 }).eq('username', u.username);
      }
    }
  }

  // Delete associated data
  const fileName = doc.file_path?.split('/').pop();
  if (fileName) await supabase.storage.from('documents').remove([fileName]);
  await supabase.from('reports').delete().eq('document_id', docId);
  await clearDocEngagement(docId);
  await supabase.from('unlocked_docs').delete().eq('doc_id', docId);
  await supabase.from('documents').delete().eq('id', docId);

  // Decrement author upload count
  if (authorName) {
    const { data: authorProfile } = await supabase.from('users').select('uploadsCount').eq('username', authorName).maybeSingle();
    if (authorProfile) {
      await supabase.from('users').update({ uploadsCount: Math.max(0, authorProfile.uploadsCount - 1) }).eq('username', authorName);
    }
  }

  res.json({ success: true });
});

// Global async error handler to prevent crashes
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err?.message || err);
  if (res.headersSent) return;
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File too large. Maximum 25 MB.' });
  if (err.type === 'entity.too.large') return res.status(400).json({ error: 'Request too large.' });
  res.status(500).json({ error: 'Server error' });
});

const server = app.listen(PORT, () => {
  console.log(`\n=============================================`);
  console.log(`📡 P2P Core Engine running at: http://localhost:${PORT}`);
  console.log(`=============================================\n`);
});
server.timeout = 180000;
