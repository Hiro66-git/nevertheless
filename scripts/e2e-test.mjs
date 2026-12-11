// End-to-end smoke test against a running local dev server.
//   1. start dev:  npx wrangler dev --port 8787 --local   (with .dev.vars set)
//   2. run:        node scripts/e2e-test.mjs
// Requires: ACCESS_KEY=test123, ADMIN_KEY=admin123, DEV_MODE=true in .dev.vars
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const BASE = process.env.BASE || 'http://localhost:8787';
const ACCESS_KEY = process.env.ACCESS_KEY || 'test123';
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin123';

globalThis.window = globalThis;
await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'crypto.js'));
const NC = globalThis.NC;

let passed = 0;
let failed = 0;
function ok(cond, label) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ FAIL: ${label}`); }
}

async function req(path, { method = 'GET', body, headers = {}, cookie } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie: cookie.startsWith('sid=') ? cookie : `sid=${cookie}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie') || '';
  const data = await res.json().catch(() => null);
  const sid = (setCookie.match(/sid=([^;]+)/) || [])[1];
  return { status: res.status, data, cookie: sid || cookie };
}

const ck = (c) => ({ cookie: c.startsWith('sid=') ? c : `sid=${c}` });

async function register(name, identity) {
  const r1 = await req('/api/auth/otp/request', { method: 'POST', body: { accessKey: ACCESS_KEY, identity } });
  ok(r1.status === 200 && r1.data.devCode, `${name}: otp issued (dev mode)`);
  const r2 = await req('/api/auth/otp/verify', { method: 'POST', body: { identity, code: r1.data.devCode } });
  ok(r2.status === 200 && r2.data.needsRegistration, `${name}: needs registration`);
  const ident = await NC.generateIdentity();
  const r3 = await req('/api/auth/register', {
    method: 'POST',
    body: {
      pendingToken: r2.data.pendingToken,
      username: name,
      agreedRules: true,
      ecdhPub: ident.pub,
      ecdhPrivWrapped: ident.privWrapped,
    },
  });
  ok(r3.status === 200 && r3.data.user, `${name}: registered`);
  const me = await req('/api/me', { cookie: r3.cookie });
  ok(me.status === 200 && me.data.user.username === name, `${name}: session works`);
  const priv = await NC.loadPrivateKey(ident.privWrapped, ident.accountSecret);
  return { name, id: r3.data.user.id, cookie: r3.cookie, pub: ident.pub, priv, secret: ident.accountSecret };
}

console.log('== health / static ==');
const h = await req('/api/health');
ok(h.status === 200 && h.data.open === true, 'health reports open');
const idx = await fetch(BASE + '/');
ok(idx.status === 200 && (await idx.text()).includes('nevertheless'), 'frontend served');

console.log('== access key gate ==');
const bad = await req('/api/auth/otp/request', { method: 'POST', body: { accessKey: 'nope', identity: 'x@gmail.com' } });
ok(bad.status === 403, 'wrong access key rejected');

console.log('== registration ==');
const alice = await register('alice', 'alice@gmail.com');
const bob = await register('bob', 'bob@gmail.com');

console.log('== admin: master key + schedule ==');
const mk = await NC.generateMaster();
const setMaster = await req('/api/admin/master', { method: 'POST', headers: { 'x-admin-key': ADMIN_KEY }, body: { pub: mk.pub } });
ok(setMaster.status === 200, 'master public key published');
const masterPriv = await NC.loadMasterPriv(mk.priv);

const force = (val) => req('/api/admin/schedule', { method: 'POST', headers: { 'x-admin-key': ADMIN_KEY }, body: { force: val } });
let f = await force('closed');
ok(f.status === 200 && f.data.open === false, 'admin forces server closed');
const closedMsg = await req('/api/community/messages', { method: 'POST', cookie: alice.cookie, body: { body: 'hi' } });
ok(closedMsg.status === 503 && closedMsg.data.closed, 'users blocked while closed');
const healthClosed = await req('/api/health');
ok(healthClosed.data.open === false && healthClosed.data.opensAt, 'health shows closed + next open time');
const adminStillWorks = await req('/api/admin/status', { headers: { 'x-admin-key': ADMIN_KEY } });
ok(adminStillWorks.status === 200, 'admin panel still works while closed');
f = await force('open');
ok(f.data.open === true, 'admin re-opens server');
f = await force(null);
ok(f.data.schedule.force === null, 'override cleared');

console.log('== community chat ==');
const c1 = await req('/api/community/messages', { method: 'POST', cookie: alice.cookie, body: { body: 'hello community' } });
ok(c1.status === 200 && c1.data.message.id > 0, 'alice posts to community');
const c2 = await req('/api/community/messages?since=0', { cookie: bob.cookie });
ok(c2.data.messages.some((m) => m.body === 'hello community'), 'bob reads community');

console.log('== moderation ==');
const bl = await req('/api/admin/blocklist', { method: 'POST', headers: { 'x-admin-key': ADMIN_KEY }, body: { blocklist: ['badword'] } });
ok(bl.status === 200, 'blocklist set');
const blocked = await req('/api/community/messages', { method: 'POST', cookie: alice.cookie, body: { body: 'this badword is here' } });
ok(blocked.status === 403, 'blocked term rejected');
const rep = await req('/api/reports', { method: 'POST', cookie: bob.cookie, body: { messageId: c1.data.message.id, reason: 'test' } });
ok(rep.status === 200, 'message reported');
const reports = await req('/api/admin/reports', { headers: { 'x-admin-key': ADMIN_KEY } });
ok(reports.data.reports.length === 1, 'admin sees report');
const del = await req('/api/admin/messages', { method: 'DELETE', headers: { 'x-admin-key': ADMIN_KEY }, body: { id: c1.data.message.id } });
ok(del.status === 200, 'admin deletes message');
const afterDel = await req('/api/community/messages?since=0', { cookie: bob.cookie });
ok(!afterDel.data.messages.some((m) => m.id === c1.data.message.id), 'deleted message gone from fresh load');

console.log('== private encrypted chat ==');
const dm = await req('/api/dm', { method: 'POST', cookie: alice.cookie, body: { peerId: bob.id } });
ok(dm.status === 200 && dm.data.created, 'alice opens DM with bob');
const conv = dm.data.conversation;
const dek = NC.newDEK();
const wMine = await NC.wrapDEK(dek, alice.pub, conv.id);
const wBob = await NC.wrapDEK(dek, bob.pub, conv.id);
const wMaster = await NC.wrapDEK(dek, mk.pub, conv.id);
const keys = await req(`/api/dm/${conv.id}/keys`, { method: 'POST', cookie: alice.cookie, body: { wrapped: wMine, peerWrapped: wBob, masterWrapped: wMaster } });
ok(keys.status === 200, 'key wraps uploaded (self + peer + master)');

const secretText = 'the secret is 42';
const encBody = await NC.encryptObject(dek, conv.id, { t: secretText });
const post = await req(`/api/dm/${conv.id}/messages`, { method: 'POST', cookie: alice.cookie, body: { body: encBody } });
ok(post.status === 200, 'encrypted DM sent');

// bob reads + decrypts
const bobsList = await req('/api/dm', { cookie: bob.cookie });
const bobsConv = bobsList.data.conversations.find((c) => c.id === conv.id);
ok(Boolean(bobsConv && bobsConv.wrapped), 'bob sees conversation with his key wrap');
const bobDek = new Uint8Array(await NC.unwrapDEK(bobsConv.wrapped, bob.priv, conv.id));
const bobsMsgs = await req(`/api/dm/${conv.id}/messages?since=0`, { cookie: bob.cookie });
const plain = await NC.decryptObject(bobsMsgs.data.messages[0].body, bobDek, conv.id);
ok(plain.t === secretText, 'bob decrypts the message');

// wrong key must fail
let wrongFailed = false;
try { await NC.decryptObject(bobsMsgs.data.messages[0].body, NC.newDEK(), conv.id); }
catch { wrongFailed = true; }
ok(wrongFailed, 'wrong key cannot decrypt');

// server sees only ciphertext
ok(!JSON.stringify(bobsMsgs.data).includes(secretText), 'server response contains no plaintext');

// admin master-key decryption
const adminConv = await req(`/api/admin/convs/${conv.id}`, { headers: { 'x-admin-key': ADMIN_KEY } });
const masterDek = new Uint8Array(await NC.unwrapDEK(adminConv.data.masterWrapped, masterPriv, conv.id));
const adminPlain = await NC.decryptObject(adminConv.data.messages[0].body, masterDek, conv.id);
ok(adminPlain.t === secretText, 'admin master key decrypts any chat');

// bob cannot open a DM to himself; alice cannot read without key already covered
const selfDm = await req('/api/dm', { method: 'POST', cookie: bob.cookie, body: { peerId: bob.id } });
ok(selfDm.status === 400, 'self-DM rejected');

console.log('== encrypted media in DM ==');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const encFile = await NC.encryptFile(new Uint8Array(png), bobDek, conv.id);
const upRes = await fetch(`${BASE}/api/media`, {
  method: 'POST',
  headers: { 'content-type': 'image/png', 'x-name': 'px.png', 'x-encrypted': '1', ...ck(bob.cookie) },
  body: encFile,
});
const up = await upRes.json();
ok(upRes.status === 200 && up.id, 'encrypted media uploaded');
if (up.id) {
  const encMsg = await NC.encryptObject(bobDek, conv.id, { t: '' });
  const sendMedia = await req(`/api/dm/${conv.id}/messages`, { method: 'POST', cookie: bob.cookie, body: { body: encMsg, mediaId: up.id } });
  ok(sendMedia.status === 200, 'encrypted media message sent');
  const mediaRes = await fetch(`${BASE}/api/media/${up.id}`, { headers: ck(alice.cookie) });
  const mediaBuf = new Uint8Array(await mediaRes.arrayBuffer());
  const decPng = await NC.decryptFile(mediaBuf, masterDek, conv.id);
  ok(Buffer.from(decPng).equals(png), 'media decrypts back to original bytes (via master key)');
  const noAuthMedia = await fetch(`${BASE}/api/media/${up.id}`);
  ok(noAuthMedia.status === 401, 'media requires auth');
}

console.log('== ban ==');
const ban = await req('/api/admin/users/ban', { method: 'POST', headers: { 'x-admin-key': ADMIN_KEY }, body: { userId: bob.id, banned: true } });
ok(ban.status === 200, 'bob banned');
const bobAfter = await req('/api/community/messages', { method: 'POST', cookie: bob.cookie, body: { body: 'as banned user' } });
ok(bobAfter.status === 401, 'banned user rejected');
await req('/api/admin/users/ban', { method: 'POST', headers: { 'x-admin-key': ADMIN_KEY }, body: { userId: bob.id, banned: false } });

console.log('== wrong admin key ==');
const wrongAdmin = await req('/api/admin/status', { headers: { 'x-admin-key': 'nope' } });
ok(wrongAdmin.status === 401, 'wrong admin key rejected');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
