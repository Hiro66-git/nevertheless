// Shared helpers for the nevertheless worker.

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function err(message, status = 400, extra = {}) {
  return json({ error: message, ...extra }, status);
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

export function now() {
  return Date.now();
}

export function randomHex(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time string comparison.
export function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a ?? ''));
  const bb = enc.encode(String(b ?? ''));
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

export function getClientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

export function parseCookies(request) {
  const header = request.headers.get('cookie') || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

export function sessionCookie(token, maxAge = 60 * 60 * 24 * 30) {
  return `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export function clearCookie() {
  return 'sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
}

// ---- config kv stored in D1 `config` table ----

export async function getConfig(env, key, fallback = null) {
  const row = await env.DB.prepare('SELECT value FROM config WHERE key = ?').bind(key).first();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export async function setConfig(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  )
    .bind(key, JSON.stringify(value))
    .run();
}

// ---- naive sliding-window rate limiter (D1) ----

export async function rateLimit(env, bucketKey, max, windowSec) {
  const t = now();
  const row = await env.DB.prepare('SELECT count, window_start FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first();
  if (!row || t - row.window_start > windowSec * 1000) {
    await env.DB.prepare(
      'INSERT INTO rate_limits (bucket_key, count, window_start) VALUES (?, 1, ?) ' +
        'ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start = excluded.window_start'
    )
      .bind(bucketKey, t)
      .run();
    return true;
  }
  if (row.count >= max) return false;
  await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?')
    .bind(bucketKey)
    .run();
  return true;
}

// ---- identity validation ----

export function classifyIdentity(raw) {
  const identity = String(raw || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity)) return { identity, type: 'email' };
  const phone = identity.replace(/[\s()-]/g, '');
  if (/^\+?[1-9]\d{6,14}$/.test(phone)) return { identity: phone, type: 'phone' };
  return null;
}

export const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

// ---- OTP send providers ----

export async function sendOtpCode(env, identity, type, code) {
  if (type === 'email' && env.RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM || 'nevertheless <onboarding@resend.dev>',
        to: [identity],
        subject: 'Your nevertheless login code',
        text: `Your verification code is: ${code}\n\nIt expires in 10 minutes. If you did not request this, ignore this email.`,
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, provider: 'resend', detail: text.slice(0, 300) };
    }
    return { ok: true, provider: 'resend' };
  }
  if (type === 'phone' && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
    const sid = env.TWILIO_ACCOUNT_SID;
    const auth = btoa(`${sid}:${env.TWILIO_AUTH_TOKEN}`);
    const body = new URLSearchParams({
      From: env.TWILIO_FROM || '',
      To: identity,
      Body: `your nevertheless code: ${code}`,
    });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, provider: 'twilio', detail: text.slice(0, 300) };
    }
    return { ok: true, provider: 'twilio' };
  }
  // No provider configured: only allowed in explicit dev mode.
  if (env.DEV_MODE === 'true') {
    return { ok: true, provider: 'dev', devCode: code };
  }
  return { ok: false, provider: 'none', detail: 'no messaging provider configured' };
}

// ---- schedule (admin live-hours) ----

export const DEFAULT_SCHEDULE = {
  tz: 'Asia/Kolkata',
  open: '00:00',
  close: '23:59',
  days: [0, 1, 2, 3, 4, 5, 6],
  force: null, // 'open' | 'closed' | null
};

function minutesOf(hhmm) {
  const [h, m] = String(hhmm).split(':').map((n) => parseInt(n, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

// Returns { weekday (0=Sun), minutes } for "now" in the given IANA timezone.
export function nowInTz(tz) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  let hour = parseInt(map.hour, 10);
  if (hour === 24) hour = 0;
  return { weekday: days[map.weekday] ?? 0, minutes: hour * 60 + parseInt(map.minute, 10) };
}

export function isOpenNow(schedule) {
  if (schedule.force === 'open') return { open: true, forced: true };
  if (schedule.force === 'closed') return { open: false, forced: true };
  const open = minutesOf(schedule.open);
  const close = minutesOf(schedule.close);
  if (open === null || close === null) return { open: true, forced: false };
  const { weekday, minutes } = nowInTz(schedule.tz || 'Asia/Kolkata');
  const days = Array.isArray(schedule.days) && schedule.days.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
  if (open === close) return { open: days.includes(weekday), forced: false }; // one-minute-ish? treat equal as always-open when all days
  if (close > open) {
    // same-day window
    return { open: days.includes(weekday) && minutes >= open && minutes < close, forced: false };
  }
  // overnight window: open from `open` until midnight, and midnight until `close`
  if (minutes >= open) return { open: days.includes(weekday), forced: false };
  if (minutes < close) {
    const yesterday = (weekday + 6) % 7;
    return { open: days.includes(yesterday), forced: false };
  }
  return { open: false, forced: false };
}

// Next time (ms epoch) the server opens, best-effort, or null.
export function nextOpenTime(schedule) {
  if (schedule.force === 'open') return null;
  const open = minutesOf(schedule.open);
  const close = minutesOf(schedule.close);
  if (open === null || close === null) return null;
  const tz = schedule.tz || 'Asia/Kolkata';
  const days = Array.isArray(schedule.days) && schedule.days.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
  const nowMs = Date.now();
  const nowMin = nowInTz(tz);
  const nowMinutes = nowMin.minutes;
  const isWindow = (wd, mins) => {
    if (!days.includes(wd)) return false;
    if (open === close) return true;
    if (close > open) return mins >= open && mins < close;
    return mins >= open || mins < close;
  };
  if (isWindow(nowMin.weekday, nowMinutes)) return nowMs;
  // scan minute-by-minute up to 8 days ahead (cheap enough: 11520 iterations max)
  for (let i = 1; i <= 8 * 24 * 60; i++) {
    const total = nowMinutes + i;
    const wd = (nowMin.weekday + Math.floor(total / (24 * 60))) % 7;
    const mins = total % (24 * 60);
    if (isWindow(wd, mins)) {
      return nowMs + i * 60 * 1000;
    }
  }
  return null;
}
