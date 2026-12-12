/**
 * VETRINIZER v4.0 — Cloudflare Worker
 * Features:
 *  - Google OAuth 2.0 Sign-In for Web (redirect) + Windows PC & Android (System Browser Handoff)
 *  - Cloudflare D1 database (auto-initializes schema on first request)
 *  - Strict server-side Gmail allowlist (pending / approved / blocked) + instant revocation
 *  - Per-user daily quota + short burst cooldown to protect Gemini free-tier RPM
 *  - Admin API for approving, pre-adding, blocking, setting limits, and adding co-admins
 *
 * Required Cloudflare Settings (Workers & Pages -> vetri-studio -> Settings):
 *  - D1 Binding: DB -> vetrinizer-db (configured in wrangler.jsonc)
 *  - Secrets (Production):
 *      GEMINI_API_KEY       = Google AI Studio key (AIza...)
 *      GOOGLE_CLIENT_ID     = Google Cloud OAuth Web Client ID
 *      GOOGLE_CLIENT_SECRET = Google Cloud OAuth Web Client Secret
 *      ADMIN_EMAIL          = Your Gmail address (comma-separated for co-admins)
 */

const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-4-neon'
]);

const ALLOWED_WEB_ORIGINS = [
  'https://vetri-studio.kongkinh193.workers.dev',
  'https://kongkinh193-coder.github.io'
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const HANDOFF_TTL_MS = 10 * 60 * 1000;     // 10 minutes
const DEFAULT_DAILY_LIMIT = 25;
const COOLDOWN_MS = 2200;                  // 2.2s gentle pacing between chunks/requests

let schemaInitialized = false;

// --- UTILS ---
function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}

function htmlRes(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function getAdminSet(env) {
  return new Set(
    String(env.ADMIN_EMAIL || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function strToBase64Url(str) {
  return bytesToBase64Url(new TextEncoder().encode(str));
}

function base64UrlToStr(b64) {
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function randomHex(byteLen = 24) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

async function getSigningKey(env) {
  const secret = env.SESSION_SECRET || `${env.GOOGLE_CLIENT_SECRET || ''}:${env.GEMINI_API_KEY || ''}:vetrinizer-v4`;
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signPayload(payloadObj, env) {
  const body = strToBase64Url(JSON.stringify(payloadObj));
  const key = await getSigningKey(env);
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  const sig = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${body}.${sig}`;
}

async function verifyPayload(token, env) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  try {
    const key = await getSigningKey(env);
    const sigPad = sig.length % 4 === 0 ? '' : '='.repeat(4 - (sig.length % 4));
    const sigBin = atob(sig.replace(/-/g, '+').replace(/_/g, '/') + sigPad);
    const sigBytes = new Uint8Array(sigBin.length);
    for (let i = 0; i < sigBin.length; i++) sigBytes[i] = sigBin.charCodeAt(i);

    const ok = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(body));
    if (!ok) return null;
    const data = JSON.parse(base64UrlToStr(body));
    if (data.exp && Date.now() > data.exp * 1000) return null;
    return data;
  } catch {
    return null;
  }
}

function isAllowedWebRedirect(urlStr) {
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr);
    return ALLOWED_WEB_ORIGINS.includes(u.origin);
  } catch {
    return false;
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// --- D1 DATABASE SCHEMA & HELPERS ---
async function ensureSchema(env) {
  if (!env.DB) throw new Error('Cloudflare D1 database binding (DB) is not configured yet.');
  if (schemaInitialized) return;

  await env.DB.batch([
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS users (
        email TEXT PRIMARY KEY,
        name TEXT DEFAULT '',
        picture TEXT DEFAULT '',
        role TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'pending',
        daily_limit INTEGER NOT NULL DEFAULT 25,
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        last_login_at TEXT DEFAULT '',
        last_active_at TEXT DEFAULT ''
      )
    `),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS usage_daily (
        email TEXT NOT NULL,
        day TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        last_request_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (email, day)
      )
    `),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS auth_handoffs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'pending',
        token TEXT DEFAULT '',
        email TEXT DEFAULT '',
        expires_at INTEGER NOT NULL
      )
    `)
  ]);
  schemaInitialized = true;
}

async function getUserWithUsage(env, email) {
  const norm = normalizeEmail(email);
  const adminSet = getAdminSet(env);
  const isEnvAdmin = adminSet.has(norm);
  const nowIso = new Date().toISOString();

  let user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(norm).first();

  if (!user && isEnvAdmin) {
    await env.DB.prepare(
      `INSERT INTO users (email, name, picture, role, status, daily_limit, note, created_at, last_login_at)
       VALUES (?, 'Admin', '', 'admin', 'approved', 9999, 'Owner Admin', ?, ?)`
    ).bind(norm, nowIso, nowIso).run();
    user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(norm).first();
  } else if (user && isEnvAdmin && (user.role !== 'admin' || user.status !== 'approved')) {
    await env.DB.prepare(
      `UPDATE users SET role = 'admin', status = 'approved' WHERE email = ?`
    ).bind(norm).run();
    user.role = 'admin';
    user.status = 'approved';
  }

  if (!user) return null;

  const usage = await env.DB.prepare(
    'SELECT count, last_request_ms FROM usage_daily WHERE email = ? AND day = ?'
  ).bind(norm, todayUtc()).first();

  return {
    email: user.email,
    name: user.name || '',
    picture: user.picture || '',
    role: user.role,
    status: user.status,
    dailyLimit: Number(user.daily_limit || DEFAULT_DAILY_LIMIT),
    usedToday: Number(usage?.count || 0),
    lastRequestMs: Number(usage?.last_request_ms || 0),
    note: user.note || '',
    createdAt: user.created_at || '',
    lastLoginAt: user.last_login_at || '',
    lastActiveAt: user.last_active_at || ''
  };
}

async function authenticateRequest(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return { error: 'Sign in with Google required.', status: 401 };
  const token = auth.slice(7).trim();
  const payload = await verifyPayload(token, env);
  if (!payload || !payload.email) return { error: 'Session expired or invalid. Please sign in again.', status: 401 };

  const user = await getUserWithUsage(env, payload.email);
  if (!user) return { error: 'Account record not found. Please sign in again.', status: 401 };
  return { user };
}

function renderHandoffHtml({ title, subtitle, badge, email, isError = false }) {
  const accent = isError ? '#c81e3a' : '#0f766e';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VETRINIZER — ${escapeHtml(title)}</title>
  <style>
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: linear-gradient(135deg, #fdf8f2 0%, #f7dfd7 50%, #f8ebc8 100%);
      color: #271314;
    }
    .box {
      max-width: 440px; width: 100%; padding: 30px 26px; text-align: center;
      border-radius: 26px; background: rgba(255, 252, 248, 0.86);
      backdrop-filter: blur(20px); border: 1px solid rgba(255, 255, 255, 0.92);
      box-shadow: 0 24px 50px -22px rgba(128, 32, 42, 0.25);
    }
    .logo {
      width: 52px; height: 52px; margin: 0 auto 14px; border-radius: 16px;
      display: grid; place-items: center; font-weight: 900; font-size: 1.4rem; color: #fffdf8;
      background: linear-gradient(145deg, #c81e3a, #9f1239, #d99b26);
      box-shadow: 0 10px 22px -8px rgba(159, 18, 57, 0.45);
    }
    .badge {
      display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 0.76rem;
      font-weight: 800; color: ${accent}; background: rgba(15, 118, 110, 0.10);
      border: 1px solid ${accent}44; margin-bottom: 10px;
    }
    h1 { font-size: 1.28rem; margin: 0 0 10px; color: #9f1239; }
    p { font-size: 0.9rem; color: #6f5355; line-height: 1.55; margin: 0 0 14px; }
    .email {
      display: inline-block; padding: 6px 14px; border-radius: 999px;
      background: rgba(248, 235, 200, 0.65); color: #6b3f04; font-weight: 700; font-size: 0.84rem;
      margin-bottom: 16px;
    }
    .hint { font-size: 0.78rem; color: #8c6c6e; }
  </style>
</head>
<body>
  <div class="box">
    <div class="logo">V</div>
    <div class="badge">${escapeHtml(badge)}</div>
    <h1>${escapeHtml(title)}</h1>
    ${email ? `<div class="email">${escapeHtml(email)}</div>` : ''}
    <p>${escapeHtml(subtitle)}</p>
    <div class="hint">You can safely close this browser tab and return to VETRINIZER.</div>
  </div>
</body>
</html>`;
}

// --- MAIN WORKER ROUTER ---
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 1. Health & Configuration Status: GET /api
    if (request.method === 'GET' && (path === '/api' || path === '/api/')) {
      return jsonRes({
        ok: true,
        service: 'VETRINIZER Gemini Proxy & Google Auth Gate',
        version: '4.0',
        keyConfigured: Boolean(env.GEMINI_API_KEY),
        googleAuthConfigured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        dbConfigured: Boolean(env.DB),
        adminConfigured: Boolean(env.ADMIN_EMAIL)
      });
    }

    // 2. Start System-Browser Handoff (for Windows .exe & Android .apk): POST /auth/handoff/start
    if (request.method === 'POST' && path === '/auth/handoff/start') {
      try {
        await ensureSchema(env);
        if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
          return jsonRes({ error: 'Google OAuth secrets (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured in Cloudflare yet.' }, 500);
        }
        const id = randomHex(24);
        const expiresAt = Date.now() + HANDOFF_TTL_MS;
        await env.DB.prepare(
          'DELETE FROM auth_handoffs WHERE expires_at < ?'
        ).bind(Date.now()).run();
        await env.DB.prepare(
          'INSERT INTO auth_handoffs (id, status, expires_at) VALUES (?, ?, ?)'
        ).bind(id, 'pending', expiresAt).run();

        const loginUrl = `${url.origin}/auth/google?mode=handoff&handoff=${encodeURIComponent(id)}`;
        return jsonRes({ handoffId: id, loginUrl, expiresAt });
      } catch (err) {
        return jsonRes({ error: err.message }, 500);
      }
    }

    // 3. Poll System-Browser Handoff: GET /auth/handoff/poll?id=...
    if (request.method === 'GET' && path === '/auth/handoff/poll') {
      try {
        await ensureSchema(env);
        const id = (url.searchParams.get('id') || '').trim();
        if (!id) return jsonRes({ error: 'Missing handoff id' }, 400);

        const row = await env.DB.prepare(
          'SELECT id, status, token, email, expires_at FROM auth_handoffs WHERE id = ?'
        ).bind(id).first();

        if (!row || Date.now() > row.expires_at) {
          return jsonRes({ status: 'expired' }, 410);
        }
        if (row.status !== 'complete' || !row.token) {
          return jsonRes({ status: 'pending' });
        }

        // Single-use claim: delete after returning token
        await env.DB.prepare('DELETE FROM auth_handoffs WHERE id = ?').bind(id).run();
        const user = await getUserWithUsage(env, row.email);
        return jsonRes({ status: 'complete', token: row.token, user });
      } catch (err) {
        return jsonRes({ error: err.message }, 500);
      }
    }

    // 4. Begin Google OAuth Redirect: GET /auth/google
    if (request.method === 'GET' && path === '/auth/google') {
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
        return htmlRes(renderHandoffHtml({
          badge: 'Setup Needed',
          title: 'Google Sign-In Not Configured Yet',
          subtitle: 'Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Cloudflare Worker Settings -> Variables and Secrets.',
          isError: true
        }), 500);
      }

      const mode = url.searchParams.get('mode') === 'handoff' ? 'handoff' : 'web';
      const handoff = (url.searchParams.get('handoff') || '').trim();
      const rawRedirect = (url.searchParams.get('redirect') || '').trim();
      const safeRedirect = isAllowedWebRedirect(rawRedirect) ? rawRedirect : `${url.origin}/`;

      const stateToken = await signPayload({
        mode,
        handoff,
        redirect: safeRedirect,
        nonce: randomHex(8),
        exp: Math.floor(Date.now() / 1000) + 600
      }, env);

      const callbackUri = `${url.origin}/auth/google/callback`;
      const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      googleAuthUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
      googleAuthUrl.searchParams.set('redirect_uri', callbackUri);
      googleAuthUrl.searchParams.set('response_type', 'code');
      googleAuthUrl.searchParams.set('scope', 'openid email profile');
      googleAuthUrl.searchParams.set('prompt', 'select_account');
      googleAuthUrl.searchParams.set('state', stateToken);

      return Response.redirect(googleAuthUrl.toString(), 302);
    }

    // 5. Google OAuth Callback: GET /auth/google/callback
    if (request.method === 'GET' && path === '/auth/google/callback') {
      try {
        await ensureSchema(env);
        const oauthErr = url.searchParams.get('error');
        if (oauthErr) {
          return htmlRes(renderHandoffHtml({
            badge: 'Sign-In Cancelled',
            title: 'Google Sign-In Was Cancelled',
            subtitle: `Google returned: ${oauthErr}. Return to VETRINIZER and try again.`,
            isError: true
          }), 400);
        }

        const code = url.searchParams.get('code') || '';
        const stateRaw = url.searchParams.get('state') || '';
        const stateData = await verifyPayload(stateRaw, env);
        if (!code || !stateData) {
          return htmlRes(renderHandoffHtml({
            badge: 'Session Expired',
            title: 'Sign-In Link Expired',
            subtitle: 'Please return to VETRINIZER and click Continue with Google again.',
            isError: true
          }), 400);
        }

        const callbackUri = `${url.origin}/auth/google/callback`;
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri: callbackUri,
            grant_type: 'authorization_code'
          })
        });

        const tokenData = await tokenRes.json();
        if (!tokenRes.ok || !tokenData.access_token) {
          throw new Error(tokenData.error_description || tokenData.error || 'Failed to exchange Google code.');
        }

        const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` }
        });
        const profile = await infoRes.json();
        if (!infoRes.ok || !profile.email) {
          throw new Error('Could not read verified email from Google.');
        }
        if (profile.email_verified === false) {
          throw new Error('Your Google account email is not verified.');
        }

        const email = normalizeEmail(profile.email);
        const name = String(profile.name || '').slice(0, 120);
        const picture = String(profile.picture || '').slice(0, 500);
        const nowIso = new Date().toISOString();
        const isEnvAdmin = getAdminSet(env).has(email);

        const existing = await env.DB.prepare('SELECT email, role, status FROM users WHERE email = ?').bind(email).first();
        if (!existing) {
          await env.DB.prepare(
            `INSERT INTO users (email, name, picture, role, status, daily_limit, note, created_at, last_login_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            email,
            name,
            picture,
            isEnvAdmin ? 'admin' : 'user',
            isEnvAdmin ? 'approved' : 'pending',
            isEnvAdmin ? 9999 : DEFAULT_DAILY_LIMIT,
            isEnvAdmin ? 'Owner Admin' : '',
            nowIso,
            nowIso
          ).run();
        } else {
          const nextRole = isEnvAdmin ? 'admin' : existing.role;
          const nextStatus = isEnvAdmin ? 'approved' : existing.status;
          await env.DB.prepare(
            `UPDATE users SET name = ?, picture = ?, role = ?, status = ?, last_login_at = ? WHERE email = ?`
          ).bind(name, picture, nextRole, nextStatus, nowIso, email).run();
        }

        const sessionToken = await signPayload({
          email,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC
        }, env);

        if (stateData.mode === 'handoff' && stateData.handoff) {
          await env.DB.prepare(
            `UPDATE auth_handoffs SET status = 'complete', token = ?, email = ? WHERE id = ?`
          ).bind(sessionToken, email, stateData.handoff).run();

          const freshUser = await getUserWithUsage(env, email);
          const msg = freshUser?.status === 'approved'
            ? 'Your Google account is verified and approved. Switch back to your VETRINIZER app—it is unlocking automatically!'
            : freshUser?.status === 'blocked'
              ? 'Signed in, but this account is currently blocked by the administrator.'
              : 'Your Google account is verified and has been sent to the VETRINIZER admin for approval. Return to the app to check status.';

          return htmlRes(renderHandoffHtml({
            badge: freshUser?.status === 'approved' ? 'Signed In ✓' : 'Account Received',
            title: 'Google Sign-In Complete',
            email,
            subtitle: msg,
            isError: freshUser?.status === 'blocked'
          }));
        }

        const target = new URL(stateData.redirect || `${url.origin}/`);
        target.hash = `auth_token=${encodeURIComponent(sessionToken)}`;
        return Response.redirect(target.toString(), 302);
      } catch (err) {
        return htmlRes(renderHandoffHtml({
          badge: 'Sign-In Error',
          title: 'Could Not Complete Google Sign-In',
          subtitle: err.message || 'Unexpected error during OAuth callback.',
          isError: true
        }), 500);
      }
    }

    // 6. Current User Profile & Status: GET /api/me
    if (request.method === 'GET' && path === '/api/me') {
      try {
        await ensureSchema(env);
        const auth = await authenticateRequest(request, env);
        if (auth.error) return jsonRes({ error: auth.error }, auth.status);
        return jsonRes({ user: auth.user });
      } catch (err) {
        return jsonRes({ error: err.message }, 500);
      }
    }

    // 7. Admin — List All Users & Today's Traffic: GET /api/admin/users
    if (request.method === 'GET' && path === '/api/admin/users') {
      try {
        await ensureSchema(env);
        const auth = await authenticateRequest(request, env);
        if (auth.error) return jsonRes({ error: auth.error }, auth.status);
        if (auth.user.role !== 'admin') return jsonRes({ error: 'Admin access required.' }, 403);

        const day = todayUtc();
        const rows = await env.DB.prepare(`
          SELECT u.email, u.name, u.picture, u.role, u.status, u.daily_limit, u.note,
                 u.created_at, u.last_login_at, u.last_active_at,
                 COALESCE(d.count, 0) AS used_today
          FROM users u
          LEFT JOIN usage_daily d ON u.email = d.email AND d.day = ?
          ORDER BY
            CASE u.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
            u.created_at DESC
        `).bind(day).all();

        const users = (rows.results || []).map(r => ({
          email: r.email,
          name: r.name || '',
          picture: r.picture || '',
          role: r.role,
          status: r.status,
          dailyLimit: Number(r.daily_limit || DEFAULT_DAILY_LIMIT),
          usedToday: Number(r.used_today || 0),
          note: r.note || '',
          createdAt: r.created_at || '',
          lastLoginAt: r.last_login_at || '',
          lastActiveAt: r.last_active_at || ''
        }));

        const stats = {
          pending: users.filter(u => u.status === 'pending').length,
          approved: users.filter(u => u.status === 'approved').length,
          blocked: users.filter(u => u.status === 'blocked').length,
          callsToday: users.reduce((sum, u) => sum + u.usedToday, 0)
        };

        return jsonRes({ users, stats, day });
      } catch (err) {
        return jsonRes({ error: err.message }, 500);
      }
    }

    // 8. Admin — Approve / Block / Pre-Add / Update User: POST /api/admin/users/upsert
    if (request.method === 'POST' && path === '/api/admin/users/upsert') {
      try {
        await ensureSchema(env);
        const auth = await authenticateRequest(request, env);
        if (auth.error) return jsonRes({ error: auth.error }, auth.status);
        if (auth.user.role !== 'admin') return jsonRes({ error: 'Admin access required.' }, 403);

        const body = await request.json();
        const email = normalizeEmail(body.email);
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return jsonRes({ error: 'Enter a valid Gmail / email address.' }, 400);
        }

        const adminSet = getAdminSet(env);
        const isOwner = adminSet.has(email);
        const status = isOwner ? 'approved' : (['approved', 'pending', 'blocked'].includes(body.status) ? body.status : 'approved');
        const role = isOwner ? 'admin' : (body.role === 'admin' ? 'admin' : 'user');
        const dailyLimit = Math.max(1, Math.min(9999, parseInt(body.dailyLimit, 10) || DEFAULT_DAILY_LIMIT));
        const note = String(body.note || '').trim().slice(0, 140);
        const nowIso = new Date().toISOString();

        const existing = await env.DB.prepare('SELECT email FROM users WHERE email = ?').bind(email).first();
        if (!existing) {
          await env.DB.prepare(
            `INSERT INTO users (email, name, picture, role, status, daily_limit, note, created_at)
             VALUES (?, '', '', ?, ?, ?, ?, ?)`
          ).bind(email, role, status, dailyLimit, note, nowIso).run();
        } else {
          await env.DB.prepare(
            `UPDATE users SET role = ?, status = ?, daily_limit = ?, note = ? WHERE email = ?`
          ).bind(role, status, dailyLimit, note, email).run();
        }

        const updated = await getUserWithUsage(env, email);
        return jsonRes({ ok: true, user: updated });
      } catch (err) {
        return jsonRes({ error: err.message }, 500);
      }
    }

    // 9. Admin — Delete User Record: POST /api/admin/users/delete
    if (request.method === 'POST' && path === '/api/admin/users/delete') {
      try {
        await ensureSchema(env);
        const auth = await authenticateRequest(request, env);
        if (auth.error) return jsonRes({ error: auth.error }, auth.status);
        if (auth.user.role !== 'admin') return jsonRes({ error: 'Admin access required.' }, 403);

        const body = await request.json();
        const email = normalizeEmail(body.email);
        if (!email) return jsonRes({ error: 'Missing email' }, 400);
        if (email === auth.user.email || getAdminSet(env).has(email)) {
          return jsonRes({ error: 'Owner admin account cannot be deleted.' }, 400);
        }

        await env.DB.batch([
          env.DB.prepare('DELETE FROM usage_daily WHERE email = ?').bind(email),
          env.DB.prepare('DELETE FROM users WHERE email = ?').bind(email)
        ]);
        return jsonRes({ ok: true });
      } catch (err) {
        return jsonRes({ error: err.message }, 500);
      }
    }

    // 10. Protected Gemini AI Proxy: POST /api
    if (request.method === 'POST' && (path === '/api' || path === '/api/')) {
      try {
        await ensureSchema(env);
        const auth = await authenticateRequest(request, env);
        if (auth.error) return jsonRes({ error: auth.error }, auth.status);

        const user = auth.user;
        if (user.status === 'blocked') {
          return jsonRes({ error: 'Access blocked by administrator.', accountStatus: 'blocked' }, 403);
        }
        if (user.status !== 'approved') {
          return jsonRes({ error: 'Account pending admin approval.', accountStatus: 'pending' }, 403);
        }

        if (!env.GEMINI_API_KEY) {
          return jsonRes({ error: 'Server GEMINI_API_KEY secret is not configured in Cloudflare.' }, 500);
        }

        // Traffic control: cooldown + daily quota (admins bypass strict caps)
        const nowMs = Date.now();
        if (user.role !== 'admin') {
          if (user.usedToday >= user.dailyLimit) {
            return jsonRes({
              error: `Daily quota reached (${user.usedToday}/${user.dailyLimit} AI calls today). Quota resets at 00:00 UTC.`,
              quota: { used: user.usedToday, limit: user.dailyLimit }
            }, 429);
          }
          if (user.lastRequestMs && (nowMs - user.lastRequestMs) < COOLDOWN_MS) {
            return jsonRes({
              error: 'Cooling down briefly to keep traffic smooth. Retrying automatically...'
            }, 429);
          }
        }

        const { model, prompt, generationConfig } = await request.json();
        const chosenModel = ALLOWED_MODELS.has(model) ? model : 'gemini-3.5-flash-lite';

        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000) {
          return jsonRes({ error: 'Invalid or oversized prompt.' }, 400);
        }

        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent`;
        const upstream = await fetch(geminiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': env.GEMINI_API_KEY
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: generationConfig || { temperature: 0.45 }
          })
        });

        const data = await upstream.json();
        if (!upstream.ok) {
          return jsonRes({ error: data.error?.message || 'Gemini API error' }, upstream.status);
        }

        const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';

        // Record successful usage in D1
        const day = todayUtc();
        const nowIso = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO usage_daily (email, day, count, last_request_ms)
            VALUES (?, ?, 1, ?)
            ON CONFLICT(email, day) DO UPDATE SET
              count = count + 1,
              last_request_ms = excluded.last_request_ms
          `).bind(user.email, day, nowMs),
          env.DB.prepare('UPDATE users SET last_active_at = ? WHERE email = ?').bind(nowIso, user.email)
        ]);

        return jsonRes({
          text,
          model: chosenModel,
          quota: { used: user.usedToday + 1, limit: user.dailyLimit }
        });
      } catch (err) {
        return jsonRes({ error: err.message || 'Proxy error' }, 500);
      }
    }

    // 11. Serve static VETRINIZER app assets from ./www for GET requests
    if (request.method === 'GET' && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return jsonRes({ error: 'Not found' }, 404);
  }
};
