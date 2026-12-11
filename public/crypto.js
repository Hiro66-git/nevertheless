/* nevertheless client-side crypto
 *
 * Model:
 *  - Every account has an ECDH P-256 keypair. The private key is stored on the
 *    server only after being wrapped with a key derived from the user's local
 *    RECOVERY KEY (32 random bytes, shown once at signup, never uploaded).
 *  - Each private conversation gets a random AES-256-GCM data key (DEK).
 *    The creator wraps the DEK to: each participant's public key, and the
 *    admin's MASTER PUBLIC key.
 *  - The server stores only ciphertext + wrapped keys. It can never decrypt.
 *  - The admin's MASTER KEY (private half) is the only thing that can unwrap
 *    every conversation key — held offline in the admin's browser only.
 *  - Message text/captions are AES-256-GCM encrypted with the DEK, bound to
 *    the conversation id (AAD). Files are IV-prefixed AES-GCM blobs.
 */
(() => {
  const te = new TextEncoder();
  const td = new TextDecoder();

  const b64 = (bytes) => {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  };
  const unb64 = (str) => {
    const s = atob(str);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const str = (s) => te.encode(s);

  async function hkdf(ikm, salt, info, len = 32) {
    const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: str(salt), info: str(info) },
      key,
      len * 8
    );
    return new Uint8Array(bits);
  }

  async function aesEncrypt(keyRaw, iv, data, aad) {
    const key = await crypto.subtle.importKey('raw', keyRaw, { name: 'AES-GCM' }, false, ['encrypt']);
    return new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: str(aad || ''), tagLength: 128 },
        key,
        data
      )
    );
  }

  async function aesDecrypt(keyRaw, iv, data, aad) {
    const key = await crypto.subtle.importKey('raw', keyRaw, { name: 'AES-GCM' }, false, ['decrypt']);
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: str(aad || ''), tagLength: 128 },
        key,
        data
      )
    );
  }

  // ---- account identity ----
  async function generateIdentity() {
    const accountSecret = rand(32);
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    const wrapped = await wrapPrivateKey(pkcs8, accountSecret);
    return {
      accountSecret: b64(accountSecret),
      pub: b64(pub),
      privWrapped: JSON.stringify(wrapped),
    };
  }

  async function wrapPrivateKey(pkcs8, accountSecret) {
    const kek = await hkdf(accountSecret, 'nc-priv-v1', 'ecdh-priv');
    const iv = rand(12);
    const ct = await aesEncrypt(kek, iv, pkcs8, 'nc-priv');
    return { v: 1, i: b64(iv), c: b64(ct) };
  }

  async function loadPrivateKey(privWrappedJson, accountSecretB64) {
    const parsed = JSON.parse(privWrappedJson);
    const kek = await hkdf(unb64(accountSecretB64), 'nc-priv-v1', 'ecdh-priv');
    const pkcs8 = await aesDecrypt(kek, unb64(parsed.i), unb64(parsed.c), 'nc-priv');
    return crypto.subtle.importKey('pkcs8', pkcs8, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  }

  // ---- DEK wrapping (participants + master) ----
  async function wrapDEK(dek, recipientPubB64, aad) {
    const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const ephPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
    const theirPub = await crypto.subtle.importKey('raw', unb64(recipientPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: 'ECDH', public: theirPub }, eph.privateKey, 256)
    );
    const kek = await hkdf(shared, 'nc-dm-v1', aad);
    const iv = rand(12);
    const ct = await aesEncrypt(kek, iv, dek, aad);
    return JSON.stringify({ v: 1, e: b64(ephPub), i: b64(iv), c: b64(ct), a: aad });
  }

  async function unwrapDEK(payloadStr, privKey, expectedAad) {
    const p = JSON.parse(payloadStr);
    const aad = p.a || expectedAad;
    if (expectedAad && p.a && p.a !== expectedAad) throw new Error('context mismatch');
    const ephPub = await crypto.subtle.importKey('raw', unb64(p.e), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: 'ECDH', public: ephPub }, privKey, 256)
    );
    const kek = await hkdf(shared, 'nc-dm-v1', aad);
    return aesDecrypt(kek, unb64(p.i), unb64(p.c), aad);
  }

  // ---- message payloads ----
  async function encryptObject(dek, aad, obj) {
    const iv = rand(12);
    const ct = await aesEncrypt(dek, iv, str(JSON.stringify(obj)), aad);
    return JSON.stringify({ v: 1, i: b64(iv), c: b64(ct), a: aad });
  }

  async function decryptObject(payloadStr, dek, expectedAad) {
    const p = JSON.parse(payloadStr);
    const aad = p.a || expectedAad || '';
    if (expectedAad && p.a && p.a !== expectedAad) throw new Error('context mismatch');
    const pt = await aesDecrypt(dek, unb64(p.i), unb64(p.c), aad);
    return JSON.parse(td.decode(pt));
  }

  // ---- files: [12-byte IV][ciphertext+tag] ----
  async function encryptFile(bytes, dek, aad) {
    const iv = rand(12);
    const ct = await aesEncrypt(dek, iv, bytes, aad);
    const out = new Uint8Array(12 + ct.length);
    out.set(iv, 0);
    out.set(ct, 12);
    return out;
  }

  async function decryptFile(buf, dek, aad) {
    const bytes = new Uint8Array(buf);
    if (bytes.length < 13) throw new Error('too short');
    return aesDecrypt(dek, bytes.slice(0, 12), bytes.slice(12), aad);
  }

  // ---- master keypair helpers (admin) ----
  async function generateMaster() {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    return { pub: b64(pub), priv: b64(pkcs8) };
  }

  async function loadMasterPriv(pkcs8B64) {
    return crypto.subtle.importKey('pkcs8', unb64(pkcs8B64), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  }

  function newDEK() {
    return rand(32);
  }

  window.NC = {
    b64, unb64, generateIdentity, loadPrivateKey, wrapDEK, unwrapDEK,
    encryptObject, decryptObject, encryptFile, decryptFile,
    generateMaster, loadMasterPriv, newDEK,
  };
})();
