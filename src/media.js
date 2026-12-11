// Media uploads (R2), GIF search, and download serving.

import { json, err, now, randomHex, getConfig } from './lib.js';

const EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
};

function kindFor(contentType, name) {
  const ct = (contentType || '').toLowerCase();
  const n = (name || '').toLowerCase();
  if (ct.startsWith('video/') || /\.(mp4|webm|mov)$/.test(n)) return 'video';
  if (ct === 'image/gif' || n.endsWith('.gif')) return 'gif';
  if (ct.startsWith('image/')) return 'image';
  return 'file';
}

// POST /api/media — raw body upload, auth via session
export async function uploadMedia(env, request, user) {
  const contentType = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
  const name = (request.headers.get('x-name') || 'file').slice(0, 200);
  const encrypted = request.headers.get('x-encrypted') === '1';
  const kind = kindFor(contentType, name);

  const declared = parseInt(request.headers.get('content-length') || '0', 10) || 0;
  const maxMb = encrypted ? 20 : 50;
  if (declared > maxMb * 1024 * 1024) return err(`file too large (max ${maxMb}MB)`, 413);

  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return err('empty file');
  if (buf.byteLength > maxMb * 1024 * 1024) return err(`file too large (max ${maxMb}MB)`, 413);

  const id = `${randomHex(12)}.${EXT[contentType.toLowerCase()] || 'bin'}`;
  await env.BUCKET.put(id, buf, {
    httpMetadata: { contentType: encrypted ? 'application/octet-stream' : contentType },
  });
  await env.DB.prepare(
    'INSERT INTO media (id, owner_id, content_type, size, kind, encrypted, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, user.id, contentType, buf.byteLength, kind, encrypted ? 1 : 0, name, now())
    .run();

  return json({ id, url: `/api/media/${id}`, kind, size: buf.byteLength, encrypted });
}

// GET /api/media/:id — members only (session cookie) or admin key header
export async function getMedia(env, request, mediaId) {
  const adminKey = request.headers.get('x-admin-key');
  if (env.ADMIN_KEY && adminKey) {
    const { timingSafeEqual } = await import('./lib.js');
    if (!timingSafeEqual(adminKey, env.ADMIN_KEY)) return err('wrong admin key', 401);
  } else {
    const { currentUser } = await import('./auth.js');
    const user = await currentUser(env, request);
    if (!user) return err('not logged in', 401);
  }
  const row = await env.DB.prepare('SELECT * FROM media WHERE id = ?').bind(mediaId).first();
  if (!row) return err('not found', 404);
  const obj = await env.BUCKET.get(mediaId);
  if (!obj) return err('not found', 404);
  const headers = {
    // always the ORIGINAL content type: the frontend decides whether to decrypt
    // (DMs) or render directly (community) before touching the bytes
    'content-type': row.content_type || 'application/octet-stream',
    'cache-control': 'private, max-age=31536000',
    'x-content-type-options': 'nosniff',
    'content-disposition': `inline; filename="${(row.name || 'file').replace(/"/g, '')}"`,
  };
  return new Response(obj.body, { headers });
}

// GET /api/gif/search?q= — optional Giphy proxy
export async function gifSearch(env, url) {
  if (!env.GIPHY_API_KEY) return err('gif search not configured', 404);
  const q = (url.searchParams.get('q') || '').slice(0, 80);
  if (!q) return err('q required');
  const upstream = await fetch(
    `https://api.giphy.com/v1/gifs/search?api_key=${env.GIPHY_API_KEY}&q=${encodeURIComponent(q)}&limit=16&rating=g`
  );
  if (!upstream.ok) return err('gif provider error', 502);
  const data = await upstream.json();
  const gifs = (data.data || []).map((g) => ({
    id: g.id,
    title: g.title || 'gif',
    url: g.images?.fixed_width?.url || g.images?.original?.url,
    preview: g.images?.fixed_width_small?.url || g.images?.preview_gif?.url,
  }));
  return json({ gifs });
}

// POST /api/media/by-url — download a remote gif/image into our bucket (server-side fetch)
export async function importRemoteMedia(env, request, user) {
  const body = await (async () => {
    try {
      return await request.json();
    } catch {
      return null;
    }
  })();
  if (!body || typeof body.url !== 'string') return err('url required');
  let parsed;
  try {
    parsed = new URL(body.url);
  } catch {
    return err('bad url');
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) return err('bad protocol');
  if (!(await getConfig(env, 'allowRemoteImport', true))) return err('disabled', 403);

  const res = await fetch(parsed.href, { redirect: 'follow' });
  if (!res.ok) return err('fetch failed', 502);
  const contentType = (res.headers.get('content-type') || '').split(';')[0];
  if (!contentType.startsWith('image/') && !contentType.startsWith('video/')) {
    return err('not an image or video', 415);
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 15 * 1024 * 1024) return err('remote file too large', 413);

  const id = `${randomHex(12)}.${EXT[contentType] || 'jpg'}`;
  await env.BUCKET.put(id, buf, { httpMetadata: { contentType } });
  await env.DB.prepare(
    'INSERT INTO media (id, owner_id, content_type, size, kind, encrypted, name, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'
  )
    .bind(id, user.id, contentType, buf.byteLength, contentType === 'image/gif' ? 'gif' : 'image', parsed.hostname, now())
    .run();
  return json({ id, url: `/api/media/${id}`, kind: contentType === 'image/gif' ? 'gif' : 'image', size: buf.byteLength, encrypted: false });
}
