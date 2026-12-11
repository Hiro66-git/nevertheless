// Community chat + end-to-end encrypted DMs.

import { json, err, readJson, now, randomHex, getConfig } from './lib.js';

const BODY_MAX = 4000;
const PAYLOAD_MAX = 64 * 1024; // encrypted payloads (text + small metadata)

async function assertNotBanned(env, user) {
  const row = await env.DB.prepare('SELECT banned FROM users WHERE id = ?').bind(user.id).first();
  if (!row || row.banned) throw Object.assign(new Error('banned'), { status: 403 });
}

async function blocklistHit(env, text) {
  if (!text) return false;
  const list = (await getConfig(env, 'blocklist', [])) || [];
  const lower = String(text).toLowerCase();
  return list.some((term) => term && lower.includes(term));
}

async function messageWithSender(env, ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = await env.DB.prepare(
    `SELECT m.id, m.channel, m.sender_id, m.body, m.media_id, m.caption, m.created_at, m.deleted, u.username
     FROM messages m LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.id IN (${placeholders}) ORDER BY m.id ASC`
  )
    .bind(...ids)
    .all();
  return rows.results || [];
}

// ---- community ----

export async function listCommunity(env, request, user, url) {
  const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
  const cols =
    'm.id, m.channel, m.sender_id, m.body, m.media_id, m.caption, m.created_at, m.deleted, u.username';
  let rows;
  if (since > 0) {
    // incremental: includes tombstones so clients can purge deleted messages
    rows = await env.DB.prepare(
      `SELECT ${cols} FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.channel = 'community' AND m.id > ? ORDER BY m.id ASC LIMIT 200`
    )
      .bind(since)
      .all();
  } else {
    // initial: latest page, newest first, then reversed to chronological
    rows = await env.DB.prepare(
      `SELECT ${cols} FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.channel = 'community' AND m.deleted = 0 ORDER BY m.id DESC LIMIT 100`
    ).all();
    rows = { results: (rows.results || []).reverse() };
  }
  return json({ messages: rows.results || [] });
}

export async function postCommunity(env, request, user) {
  await assertNotBanned(env, user);
  const body = await readJson(request);
  if (!body) return err('invalid JSON body');
  const text = body.body != null ? String(body.body).trim() : '';
  const mediaId = body.mediaId ? String(body.mediaId) : null;
  const caption = body.caption != null ? String(body.caption).trim() : '';
  if (!text && !mediaId) return err('message is empty');
  if (text.length > BODY_MAX) return err('message too long');
  if (caption.length > 500) return err('caption too long');
  if (await blocklistHit(env, text) || (await blocklistHit(env, caption))) {
    return err('this content is blocked by the house rules', 403);
  }
  if (mediaId) {
    const m = await env.DB.prepare('SELECT id, encrypted FROM media WHERE id = ?').bind(mediaId).first();
    if (!m) return err('media not found');
    if (m.encrypted) return err('encrypted media belongs in a private chat');
  }
  const res = await env.DB.prepare(
    "INSERT INTO messages (channel, sender_id, body, media_id, caption, created_at, deleted) VALUES ('community', ?, ?, ?, ?, ?, 0)"
  )
    .bind(user.id, text || null, mediaId, caption || null, now())
    .run();
  const id = res.meta.last_row_id;
  const [msg] = await messageWithSender(env, [id]);
  return json({ message: msg });
}

// ---- direct messages ----

function sortedPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

async function getConversation(env, convId) {
  return env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first();
}

async function memberOf(env, conv, userId) {
  return conv && (conv.member_a === userId || conv.member_b === userId);
}

export async function listDms(env, request, user) {
  const rows = await env.DB.prepare(
    `SELECT c.id, c.member_a, c.member_b, c.master_wrapped, c.created_at, k.wrapped,
            p.id AS peer_id, p.username AS peer_username, p.ecdh_pub AS peer_pub
     FROM conversations c
     JOIN conversation_keys k ON k.conv_id = c.id AND k.user_id = ?
     JOIN users p ON p.id = CASE WHEN c.member_a = ? THEN c.member_b ELSE c.member_a END
     WHERE c.member_a = ? OR c.member_b = ?
     ORDER BY c.created_at ASC`
  )
    .bind(user.id, user.id, user.id, user.id)
    .all();

  const convs = rows.results || [];
  const out = [];
  for (const c of convs) {
    const last = await env.DB.prepare(
      'SELECT id, sender_id, body, media_id, created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1'
    )
      .bind(c.id)
      .first();
    out.push({
      id: c.id,
      peer: { id: c.peer_id, username: c.peer_username, ecdhPub: c.peer_pub },
      wrapped: c.wrapped,
      createdAt: c.created_at,
      last: last || null,
    });
  }
  return json({ conversations: out });
}

// POST /api/dm { peerId } -> create or fetch conversation
export async function createDm(env, request, user) {
  await assertNotBanned(env, user);
  const body = await readJson(request);
  if (!body || !body.peerId) return err('peerId required');
  if (body.peerId === user.id) return err('cannot message yourself');

  const peer = await env.DB.prepare(
    'SELECT id, username, ecdh_pub, banned FROM users WHERE id = ?'
  )
    .bind(body.peerId)
    .first();
  if (!peer || peer.banned) return err('user not found', 404);
  if (!peer.ecdh_pub) return err('that user has no encryption keys yet');

  const [a, b] = sortedPair(user.id, peer.id);
  let conv = await env.DB.prepare(
    'SELECT * FROM conversations WHERE member_a = ? AND member_b = ?'
  )
    .bind(a, b)
    .first();
  let created = false;
  if (!conv) {
    const id = randomHex(12);
    await env.DB.prepare(
      'INSERT INTO conversations (id, member_a, member_b, master_wrapped, created_at) VALUES (?, ?, ?, NULL, ?)'
    )
      .bind(id, a, b, now())
      .run();
    conv = { id, member_a: a, member_b: b, master_wrapped: null, created_at: now() };
    created = true;
  } else {
    // If a previous attempt crashed before uploading keys, treat it as fresh
    // so the client can regenerate the DEK and (re)upload wraps.
    const keyCount = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM conversation_keys WHERE conv_id = ?'
    )
      .bind(conv.id)
      .first();
    if (keyCount && keyCount.c === 0) created = true;
  }
  const myKey = await env.DB.prepare(
    'SELECT wrapped FROM conversation_keys WHERE conv_id = ? AND user_id = ?'
  )
    .bind(conv.id, user.id)
    .first();

  return json({
    conversation: {
      id: conv.id,
      createdAt: conv.created_at,
      hasMasterWrap: Boolean(conv.master_wrapped),
      wrapped: myKey ? myKey.wrapped : null,
      peer: { id: peer.id, username: peer.username, ecdhPub: peer.ecdh_pub },
      self: { id: user.id, username: user.username, ecdhPub: user.ecdh_pub },
    },
    created,
  });
}

// POST /api/dm/:id/keys { wrapped, peerWrapped, masterWrapped }
// The conversation creator wraps the DEK for both members and for the admin master key.
export async function uploadDmKeys(env, request, user, convId) {
  const conv = await getConversation(env, convId);
  if (!(await memberOf(env, conv, user.id))) return err('not a member', 403);
  const existing = await env.DB.prepare(
    'SELECT wrapped FROM conversation_keys WHERE conv_id = ? AND user_id = ?'
  )
    .bind(convId, user.id)
    .first();
  if (existing) return err('keys already set', 409);

  const body = await readJson(request);
  if (!body || typeof body.wrapped !== 'string') return err('wrapped key required');
  if (body.wrapped.length > 4000 || (body.peerWrapped && body.peerWrapped.length > 4000)) {
    return err('key payload too large');
  }
  if (body.masterWrapped && body.masterWrapped.length > 4000) return err('key payload too large');
  const peerId = conv.member_a === user.id ? conv.member_b : conv.member_a;
  if (!body.peerWrapped) return err('peer wrapped key required');

  await env.DB.prepare(
    'INSERT OR REPLACE INTO conversation_keys (conv_id, user_id, wrapped) VALUES (?, ?, ?)'
  )
    .bind(convId, user.id, body.wrapped)
    .run();
  await env.DB.prepare(
    'INSERT OR REPLACE INTO conversation_keys (conv_id, user_id, wrapped) VALUES (?, ?, ?)'
  )
    .bind(convId, peerId, body.peerWrapped)
    .run();
  if (body.masterWrapped && !conv.master_wrapped) {
    await env.DB.prepare('UPDATE conversations SET master_wrapped = ? WHERE id = ?')
      .bind(body.masterWrapped, convId)
      .run();
  }
  return json({ ok: true });
}

export async function listDmMessages(env, request, user, convId, url) {
  const conv = await getConversation(env, convId);
  if (!(await memberOf(env, conv, user.id))) return err('not a member', 403);
  const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
  const cols =
    'm.id, m.channel, m.sender_id, m.body, m.media_id, m.caption, m.created_at, m.deleted, u.username';
  let rows;
  if (since > 0) {
    rows = await env.DB.prepare(
      `SELECT ${cols} FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.channel = ? AND m.id > ? ORDER BY m.id ASC LIMIT 200`
    )
      .bind(convId, since)
      .all();
  } else {
    rows = await env.DB.prepare(
      `SELECT ${cols} FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.channel = ? AND m.deleted = 0 ORDER BY m.id DESC LIMIT 100`
    )
      .bind(convId)
      .all();
    rows = { results: (rows.results || []).reverse() };
  }
  return json({ messages: rows.results || [] });
}

export async function postDm(env, request, user, convId) {
  await assertNotBanned(env, user);
  const conv = await getConversation(env, convId);
  if (!(await memberOf(env, conv, user.id))) return err('not a member', 403);
  const body = await readJson(request);
  if (!body) return err('invalid JSON body');
  const payload = body.body ? String(body.body) : '';
  const mediaId = body.mediaId ? String(body.mediaId) : null;
  const caption = body.caption ? String(body.caption) : '';
  if (!payload && !mediaId) return err('message is empty');
  if (payload.length > PAYLOAD_MAX || caption.length > PAYLOAD_MAX) return err('payload too large');
  if (mediaId) {
    const m = await env.DB.prepare('SELECT id, encrypted, owner_id FROM media WHERE id = ?').bind(mediaId).first();
    if (!m) return err('media not found');
    if (!m.encrypted) return err('private chat media must be encrypted before upload');
    if (m.owner_id !== user.id) return err('not your upload', 403);
  }
  const res = await env.DB.prepare(
    'INSERT INTO messages (channel, sender_id, body, media_id, caption, created_at, deleted) VALUES (?, ?, ?, ?, ?, ?, 0)'
  )
    .bind(convId, user.id, payload || null, mediaId, caption || null, now())
    .run();
  const [msg] = await messageWithSender(env, [res.meta.last_row_id]);
  return json({ message: msg });
}

// DELETE /api/messages/:id — sender or admin key holder handled in router (admin passes force=true)
export async function deleteMessage(env, messageId, user, isAdmin) {
  const msg = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(messageId).first();
  if (!msg) return err('not found', 404);
  if (!isAdmin && msg.sender_id !== user.id) return err('not your message', 403);
  if (!isAdmin && msg.channel !== 'community') return err('private messages can only be deleted by admins', 403);
  await env.DB.prepare('UPDATE messages SET deleted = 1, body = NULL, media_id = NULL, caption = NULL WHERE id = ?')
    .bind(messageId)
    .run();
  return json({ ok: true });
}

export async function searchUsers(env, user, url) {
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  if (q.length < 1) return json({ users: [] });
  const rows = await env.DB.prepare(
    'SELECT id, username FROM users WHERE banned = 0 AND username LIKE ? AND id != ? LIMIT 20'
  )
    .bind(`%${q}%`, user.id)
    .all();
  return json({ users: rows.results || [] });
}

export async function reportMessage(env, request, user) {
  const body = await readJson(request);
  if (!body || !body.messageId) return err('messageId required');
  const msg = await env.DB.prepare('SELECT id, channel FROM messages WHERE id = ?')
    .bind(body.messageId)
    .first();
  if (!msg) return err('message not found', 404);
  const already = await env.DB.prepare(
    'SELECT id FROM reports WHERE message_id = ? AND reporter_id = ?'
  )
    .bind(body.messageId, user.id)
    .first();
  if (already) return err('already reported', 409);
  await env.DB.prepare(
    'INSERT INTO reports (message_id, reporter_id, reason, created_at, handled) VALUES (?, ?, ?, ?, 0)'
  )
    .bind(body.messageId, user.id, String(body.reason || '').slice(0, 500), now())
    .run();
  return json({ ok: true });
}
