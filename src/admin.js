// Admin endpoints — all gated by the ADMIN_KEY secret (header: x-admin-key).

import { json, err, readJson, timingSafeEqual, getConfig, setConfig, now, rateLimit } from './lib.js';
import { DEFAULT_SCHEDULE, isOpenNow, nextOpenTime } from './lib.js';

export async function requireAdmin(env, request) {
  if (!env.ADMIN_KEY) return err('admin key not configured (wrangler secret put ADMIN_KEY)', 503);
  const given = request.headers.get('x-admin-key') || '';
  if (!given || !timingSafeEqual(given, env.ADMIN_KEY)) return err('wrong admin key', 401);
  return null;
}

export async function adminStatus(env) {
  const users = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
  const messages = await env.DB.prepare("SELECT COUNT(*) AS c FROM messages WHERE channel = 'community' AND deleted = 0").first();
  const convs = await env.DB.prepare('SELECT COUNT(*) AS c FROM conversations').first();
  const openReports = await env.DB.prepare('SELECT COUNT(*) AS c FROM reports WHERE handled = 0').first();
  const schedule = await getConfig(env, 'schedule', DEFAULT_SCHEDULE);
  const accessKeys = await getConfig(env, 'accessKeys', []);
  const masterPub = await getConfig(env, 'masterPub', null);
  const blocklist = await getConfig(env, 'blocklist', []);
  const state = isOpenNow(schedule);
  return json({
    users: users.c,
    communityMessages: messages.c,
    conversations: convs.c,
    openReports: openReports.c,
    schedule,
    open: state.open,
    opensAt: state.open ? null : nextOpenTime(schedule),
    accessKeys,
    hasMasterPub: Boolean(masterPub),
    blocklist,
    providers: {
      email: env.RESEND_API_KEY ? 'resend' : 'none',
      sms: env.TWILIO_ACCOUNT_SID ? 'twilio' : 'none',
      devMode: env.DEV_MODE === 'true',
    },
  });
}

export async function adminSchedule(env, request) {
  const body = await readJson(request);
  if (!body) return err('invalid JSON body');
  const cur = await getConfig(env, 'schedule', DEFAULT_SCHEDULE);
  const next = { ...cur };
  if (typeof body.tz === 'string' && body.tz) next.tz = body.tz.slice(0, 64);
  if (typeof body.open === 'string' && /^\d{1,2}:\d{2}$/.test(body.open)) next.open = body.open;
  if (typeof body.close === 'string' && /^\d{1,2}:\d{2}$/.test(body.close)) next.close = body.close;
  if (Array.isArray(body.days)) {
    const days = body.days.map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6);
    if (days.length) next.days = [...new Set(days)].sort();
  }
  if (body.force === 'open' || body.force === 'closed' || body.force === null) next.force = body.force;
  await setConfig(env, 'schedule', next);
  const state = isOpenNow(next);
  return json({ ok: true, schedule: next, open: state.open, opensAt: state.open ? null : nextOpenTime(next) });
}

export async function adminAccessKeys(env, request, url) {
  const keys = (await getConfig(env, 'accessKeys', [])) || [];
  if (request.method === 'GET') return json({ keys });
  const body = await readJson(request);
  if (!body || typeof body.key !== 'string' || body.key.length < 6) {
    return err('key must be at least 6 characters');
  }
  const key = body.key.slice(0, 100);
  if (!keys.includes(key)) {
    keys.push(key);
    await setConfig(env, 'accessKeys', keys);
  }
  return json({ ok: true, keys });
}

export async function adminAccessKeyDelete(env, request) {
  const body = await readJson(request);
  if (!body || typeof body.key !== 'string') return err('key required');
  const keys = ((await getConfig(env, 'accessKeys', [])) || []).filter((k) => k !== body.key);
  await setConfig(env, 'accessKeys', keys);
  return json({ ok: true, keys });
}

export async function adminReports(env) {
  const rows = await env.DB.prepare(
    `SELECT r.id, r.message_id, r.reason, r.created_at, r.handled,
            u.username AS reporter, m.channel, m.sender_id, m.body, m.media_id, m.caption, m.deleted, m.created_at AS msg_created,
            s.username AS sender
     FROM reports r
     LEFT JOIN users u ON u.id = r.reporter_id
     LEFT JOIN messages m ON m.id = r.message_id
     LEFT JOIN users s ON s.id = m.sender_id
     ORDER BY r.handled ASC, r.id DESC LIMIT 100`
  ).all();
  return json({ reports: rows.results || [] });
}

export async function adminHandleReport(env, request) {
  const body = await readJson(request);
  if (!body || !body.id) return err('id required');
  await env.DB.prepare('UPDATE reports SET handled = 1 WHERE id = ?').bind(body.id).run();
  return json({ ok: true });
}

export async function adminDeleteMessage(env, messageId) {
  const msg = await env.DB.prepare('SELECT id FROM messages WHERE id = ?').bind(messageId).first();
  if (!msg) return err('not found', 404);
  await env.DB.prepare('UPDATE messages SET deleted = 1, body = NULL, media_id = NULL, caption = NULL WHERE id = ?')
    .bind(messageId)
    .run();
  return json({ ok: true });
}

export async function adminUsers(env, url) {
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const rows = q
    ? await env.DB.prepare(
        'SELECT id, username, identity, identity_type, banned, created_at FROM users WHERE username LIKE ? ORDER BY created_at DESC LIMIT 50'
      )
        .bind(`%${q}%`)
        .all()
    : await env.DB.prepare(
        'SELECT id, username, identity, identity_type, banned, created_at FROM users ORDER BY created_at DESC LIMIT 50'
      ).all();
  return json({ users: rows.results || [] });
}

export async function adminBan(env, request) {
  const body = await readJson(request);
  if (!body || !body.userId) return err('userId required');
  const banned = body.banned ? 1 : 0;
  await env.DB.prepare('UPDATE users SET banned = ? WHERE id = ?').bind(banned, body.userId).run();
  if (banned) {
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(body.userId).run();
  }
  return json({ ok: true });
}

export async function adminBlocklist(env, request) {
  if (request.method === 'GET') {
    return json({ blocklist: (await getConfig(env, 'blocklist', [])) || [] });
  }
  const body = await readJson(request);
  if (!body || !Array.isArray(body.blocklist)) return err('blocklist array required');
  const list = body.blocklist
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 200);
  await setConfig(env, 'blocklist', list);
  return json({ ok: true, blocklist: list });
}

export async function adminMaster(env, request) {
  if (request.method === 'GET') {
    return json({ masterPub: (await getConfig(env, 'masterPub', null)) || null });
  }
  const body = await readJson(request);
  if (!body || typeof body.pub !== 'string' || body.pub.length < 20 || body.pub.length > 400) {
    return err('invalid public key');
  }
  await setConfig(env, 'masterPub', body.pub);
  return json({ ok: true });
}

// Admin conversation browser: ciphertext only; decryption happens in the admin's browser with the master key.
export async function adminConvs(env) {
  const rows = await env.DB.prepare(
    `SELECT c.id, c.master_wrapped, c.created_at,
            a.username AS username_a, b.username AS username_b
     FROM conversations c
     JOIN users a ON a.id = c.member_a
     JOIN users b ON b.id = c.member_b
     ORDER BY c.created_at DESC LIMIT 200`
  ).all();
  return json({ conversations: rows.results || [] });
}

export async function adminConvMessages(env, convId) {
  const conv = await env.DB.prepare('SELECT id, master_wrapped FROM conversations WHERE id = ?')
    .bind(convId)
    .first();
  if (!conv) return err('not found', 404);
  const rows = await env.DB.prepare(
    `SELECT m.id, m.sender_id, m.body, m.media_id, m.caption, m.created_at, m.deleted, u.username
     FROM messages m LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.channel = ? ORDER BY m.id ASC LIMIT 500`
  )
    .bind(convId)
    .all();
  return json({ masterWrapped: conv.master_wrapped, messages: rows.results || [] });
}

export async function adminOtpSend(env, request) {
  // Emergency: admin-triggered code for an identity (e.g. admin locked out, DEV_MODE off).
  if (!(await rateLimit(env, 'admin:otp', 10, 3600))) return err('rate limited', 429);
  const { sendOtpCode } = await import('./lib.js');
  const body = await readJson(request);
  if (!body || !body.identity) return err('identity required');
  const { classifyIdentity } = await import('./lib.js');
  const id = classifyIdentity(body.identity);
  if (!id) return err('invalid identity');
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const { sha256Hex } = await import('./lib.js');
  const codeHash = await sha256Hex(`${id.identity}:${code}`);
  await env.DB.prepare(
    'INSERT INTO otp_codes (identity, code_hash, expires_at, attempts, sent_at) VALUES (?, ?, ?, 0, ?) ' +
      'ON CONFLICT(identity) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, sent_at = excluded.sent_at'
  )
    .bind(id.identity, codeHash, now() + 10 * 60 * 1000, now())
    .run();
  const sent = await sendOtpCode(env, id.identity, id.type, code);
  return json({ ok: sent.ok, provider: sent.provider, devCode: sent.devCode || null, detail: sent.detail || null });
}
