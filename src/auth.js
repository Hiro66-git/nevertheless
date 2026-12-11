// Access-key gate + OTP login/registration.

import {
  json,
  err,
  readJson,
  now,
  randomHex,
  sha256Hex,
  timingSafeEqual,
  parseCookies,
  sessionCookie,
  clearCookie,
  getClientIp,
  rateLimit,
  classifyIdentity,
  USERNAME_RE,
  sendOtpCode,
  getConfig,
} from './lib.js';

const OTP_TTL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 60 * 60 * 24 * 30 * 1000;

export async function isValidAccessKey(env, accessKey) {
  if (!accessKey) return false;
  if (env.ACCESS_KEY && timingSafeEqual(accessKey, env.ACCESS_KEY)) return true;
  const keys = (await getConfig(env, 'accessKeys', [])) || [];
  return keys.some((k) => timingSafeEqual(accessKey, k));
}

export async function currentUser(env, request) {
  const cookies = parseCookies(request);
  const token = cookies.sid;
  if (!token) {
    const auth = request.headers.get('authorization') || '';
    if (auth.startsWith('Bearer ')) return sessionUser(env, auth.slice(7));
    return null;
  }
  return sessionUser(env, token);
}

async function sessionUser(env, token) {
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .first();
  if (!row || row.expires_at < now()) {
    if (row) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  const user = await env.DB.prepare(
    'SELECT id, username, identity, identity_type, ecdh_pub, ecdh_priv_wrapped, banned, agreed_rules, created_at FROM users WHERE id = ?'
  )
    .bind(row.user_id)
    .first();
  if (!user || user.banned) return null;
  // sliding expiry
  await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
    .bind(now() + SESSION_TTL_MS, tokenHash)
    .run();
  return { ...user, token };
}

async function issueSession(env, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare('INSERT OR REPLACE INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(tokenHash, userId, now() + SESSION_TTL_MS)
    .run();
  return token;
}

// POST /api/auth/otp/request { accessKey, identity }
export async function otpRequest(env, request) {
  const body = await readJson(request);
  if (!body) return err('invalid JSON body');
  if (!(await isValidAccessKey(env, body.accessKey))) return err('invalid access key', 403);

  const id = classifyIdentity(body.identity);
  if (!id) return err('provide a valid email address or phone number');

  const ip = getClientIp(request);
  if (!(await rateLimit(env, `otp:ip:${ip}`, 10, 3600))) return err('too many requests, try later', 429);
  if (!(await rateLimit(env, `otp:id:${id.identity}`, 3, 3600))) return err('too many codes requested, try later', 429);

  // opportunistic cleanup
  await env.DB.prepare('DELETE FROM otp_codes WHERE expires_at < ?').bind(now()).run();

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const codeHash = await sha256Hex(`${id.identity}:${code}`);
  await env.DB.prepare(
    'INSERT INTO otp_codes (identity, code_hash, expires_at, attempts, sent_at) VALUES (?, ?, ?, 0, ?) ' +
      'ON CONFLICT(identity) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, sent_at = excluded.sent_at'
  )
    .bind(id.identity, codeHash, now() + OTP_TTL_MS, now())
    .run();

  const sent = await sendOtpCode(env, id.identity, id.type, code);
  if (!sent.ok) return err(`could not send verification code (${sent.provider}): ${sent.detail || ''}`, 502);

  const out = { ok: true, identity: id.identity, type: id.type };
  if (sent.devCode) out.devCode = sent.devCode; // only when DEV_MODE=true
  return json(out);
}

// POST /api/auth/otp/verify { identity, code }
export async function otpVerify(env, request) {
  const body = await readJson(request);
  if (!body) return err('invalid JSON body');
  const id = classifyIdentity(body.identity);
  if (!id) return err('invalid identity');

  const row = await env.DB.prepare('SELECT * FROM otp_codes WHERE identity = ?').bind(id.identity).first();
  if (!row || row.expires_at < now()) return err('code expired, request a new one', 400);
  if (row.attempts >= 5) {
    await env.DB.prepare('DELETE FROM otp_codes WHERE identity = ?').bind(id.identity).run();
    return err('too many wrong attempts, request a new code', 429);
  }
  const codeHash = await sha256Hex(`${id.identity}:${String(body.code || '').trim()}`);
  if (!timingSafeEqual(codeHash, row.code_hash)) {
    await env.DB.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE identity = ?')
      .bind(id.identity)
      .run();
    return err('wrong code', 401);
  }

  const user = await env.DB.prepare(
    'SELECT id, username, identity, identity_type, ecdh_pub, ecdh_priv_wrapped, banned FROM users WHERE identity = ?'
  )
    .bind(id.identity)
    .first();
  await env.DB.prepare('DELETE FROM otp_codes WHERE identity = ?').bind(id.identity).run();

  if (user) {
    if (user.banned) return err('this account is banned', 403);
    const token = await issueSession(env, user.id);
    return json({ ok: true, user: publicUser(user) }, 200, { 'set-cookie': sessionCookie(token) });
  }

  // new identity -> short-lived pending token for registration
  if (!rateLimitSafe(await rateLimit(env, `reg:${id.identity}`, 10, 3600))) return err('try later', 429);
  const pendingToken = randomHex(24);
  await env.DB.prepare(
    'INSERT INTO pending_registrations (token, identity, identity_type, expires_at) VALUES (?, ?, ?, ?)'
  )
    .bind(await sha256Hex(pendingToken), id.identity, id.type, now() + PENDING_TTL_MS)
    .run();
  return json({ ok: true, needsRegistration: true, pendingToken });
}

function rateLimitSafe(v) {
  return v;
}

// POST /api/auth/register { pendingToken, username, agreedRules, ecdhPub, ecdhPrivWrapped }
export async function register(env, request) {
  const body = await readJson(request);
  if (!body) return err('invalid JSON body');
  if (!body.pendingToken) return err('missing pending token');
  const tokenHash = await sha256Hex(String(body.pendingToken));
  const pending = await env.DB.prepare('SELECT * FROM pending_registrations WHERE token = ?')
    .bind(tokenHash)
    .first();
  if (!pending || pending.expires_at < now()) return err('registration session expired, start over', 400);

  const username = String(body.username || '').trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    return err('username must be 3-20 chars: a-z, 0-9, underscore');
  }
  if (!body.agreedRules) return err('you must accept the house rules', 400);
  if (!body.ecdhPub || !body.ecdhPrivWrapped) return err('missing encryption keys', 400);
  if (String(body.ecdhPub).length > 200 || String(body.ecdhPrivWrapped).length > 4000) {
    return err('encryption keys look wrong', 400);
  }

  const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (exists) return err('username already taken', 409);
  const idExists = await env.DB.prepare('SELECT id FROM users WHERE identity = ?')
    .bind(pending.identity)
    .first();
  if (idExists) return err('identity already registered, just log in', 409);

  const userId = randomHex(16);
  try {
    await env.DB.prepare(
      'INSERT INTO users (id, username, identity, identity_type, ecdh_pub, ecdh_priv_wrapped, agreed_rules, banned, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)'
    )
      .bind(userId, username, pending.identity, pending.identity_type, body.ecdhPub, body.ecdhPrivWrapped, now())
      .run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) return err('username or identity already taken', 409);
    throw e;
  }
  await env.DB.prepare('DELETE FROM pending_registrations WHERE token = ?').bind(tokenHash).run();

  const token = await issueSession(env, userId);
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  return json({ ok: true, user: publicUser(user) }, 200, { 'set-cookie': sessionCookie(token) });
}

// POST /api/auth/logout
export async function logout(env, request) {
  const cookies = parseCookies(request);
  if (cookies.sid) {
    const tokenHash = await sha256Hex(cookies.sid);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
}

// GET /api/me
export async function me(env, request) {
  const user = await currentUser(env, request);
  if (!user) return err('not logged in', 401);
  const masterPub = (await getConfig(env, 'masterPub', null)) || null;
  return json({
    user: publicUser(user),
    masterPub,
    giphy: Boolean(env.GIPHY_API_KEY),
  });
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    identityType: user.identity_type,
    ecdhPub: user.ecdh_pub,
    ecdhPrivWrapped: user.ecdh_priv_wrapped || null,
    agreedRules: Boolean(user.agreed_rules),
    createdAt: user.created_at,
  };
}
