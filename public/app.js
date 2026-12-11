/* nevertheless frontend */
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];

  const S = {
    accessKey: sessionStorage.getItem('nc_ak') || '',
    user: null,
    masterPub: null,
    giphy: false,
    myPriv: null,
    accountSecret: localStorage.getItem('nc_secret') || null,
    community: [],
    communitySince: 0,
    convs: [],
    active: null, // {type:'community'} | {type:'dm', id, dek, peer}
    dmMsgs: {},
    dmSince: {},
    adminKey: sessionStorage.getItem('nc_admin') || '',
    masterPriv: sessionStorage.getItem('nc_master') || '',
    closed: false,
    pendingToken: null,
    pendingIdentity: null,
    pendingFile: null,
    mediaCache: new Map(),
    pollTick: 0,
    recoveryResolve: null,
  };

  let pollTimer = null;
  let healthTimer = null;
  let toastTimer = null;

  // ---------- helpers ----------
  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function show(id) {
    for (const s of ['#screen-closed', '#screen-auth', '#screen-chat']) $(s).classList.add('hidden');
    $(id).classList.remove('hidden');
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(el) {
    const m = el.closest ? el.closest('.modal') : $(el);
    if (m) m.classList.add('hidden');
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { ...(opts.json !== false ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) },
      body: opts.body !== undefined ? (opts.json === false ? opts.body : JSON.stringify(opts.body)) : undefined,
      credentials: 'same-origin',
    });
    let data = null;
    try { data = await res.json(); } catch { /* noop */ }
    if (!res.ok) {
      const e = new Error((data && (data.error || data.detail)) || res.statusText);
      e.status = res.status;
      e.data = data || {};
      if (data && data.closed) showClosed(data.opensAt);
      throw e;
    }
    return data;
  }

  async function adminApi(path, opts = {}) {
    return api(path, { ...opts, headers: { ...(opts.headers || {}), 'x-admin-key': S.adminKey } });
  }

  function fmtTime(ts) {
    try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
    catch { return ''; }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- health / closed screen ----------
  async function checkHealth(silent = true) {
    try {
      const h = await (await fetch('/api/health')).json();
      if (!h.open) {
        showClosed(h.opensAt);
      } else if (S.closed) {
        location.reload();
      } else if (!S.user && !silent) {
        // nothing
      }
      return h;
    } catch { /* ignore */ }
  }

  function showClosed(opensAt) {
    S.closed = true;
    stopPolling();
    show('#screen-closed');
    const tick = () => {
      const el = $('#closed-opens');
      if (!opensAt) { el.textContent = 'opens soon'; return; }
      const diff = opensAt - Date.now();
      if (diff <= 0) { el.textContent = 'opening…'; return; }
      const h = Math.floor(diff / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);
      const sec = Math.floor((diff % 60000) / 1000);
      el.textContent = h > 0
        ? `opens in ${h}h ${m}m`
        : `opens in ${m}m ${sec}s`;
    };
    tick();
    clearInterval(healthTimer);
    healthTimer = setInterval(async () => {
      tick();
      const h = await checkHealth(true);
      if (h && h.open) location.reload();
    }, 1000);
  }

  // ---------- auth ----------
  function showAuthStep(step) {
    for (const s of ['#auth-gate', '#auth-otp', '#auth-register']) $(s).classList.add('hidden');
    $(`#auth-${step}`).classList.remove('hidden');
  }

  function showAuth() {
    show('#screen-auth');
    showAuthStep(S.accessKey ? 'otp' : 'gate');
  }

  $('#btn-gate').onclick = () => {
    const k = $('#inp-accesskey').value.trim();
    if (!k) return toast('enter your access key');
    S.accessKey = k;
    sessionStorage.setItem('nc_ak', k);
    showAuthStep('otp');
    $('#inp-identity').focus();
  };

  $('#btn-back-gate').onclick = () => {
    S.accessKey = '';
    sessionStorage.removeItem('nc_ak');
    showAuthStep('gate');
  };

  $('#btn-send-code').onclick = async () => {
    const identity = $('#inp-identity').value.trim();
    $('#auth-msg').textContent = '';
    if (!identity) return toast('enter your Gmail or phone');
    try {
      const r = await api('/api/auth/otp/request', { method: 'POST', body: { accessKey: S.accessKey, identity } });
      $('#otp-code-row').classList.remove('hidden');
      if (r.devCode) {
        $('#inp-code').value = r.devCode;
        $('#auth-msg').textContent = 'DEV_MODE: code filled automatically';
        $('#auth-msg').style.color = 'var(--accent2)';
      } else {
        $('#auth-msg').textContent = `code sent to ${r.identity}`;
        $('#auth-msg').style.color = 'var(--muted)';
        $('#inp-code').focus();
      }
    } catch (e) {
      $('#auth-msg').textContent = e.message;
      $('#auth-msg').style.color = 'var(--danger)';
      if (e.status === 403) { S.accessKey = ''; sessionStorage.removeItem('nc_ak'); }
    }
  };

  $('#btn-verify').onclick = async () => {
    const identity = $('#inp-identity').value.trim();
    const code = $('#inp-code').value.trim();
    $('#auth-msg').textContent = '';
    try {
      const r = await api('/api/auth/otp/verify', { method: 'POST', body: { identity, code } });
      if (r.needsRegistration) {
        S.pendingToken = r.pendingToken;
        S.pendingIdentity = identity;
        showAuthStep('register');
        $('#inp-username').focus();
      } else {
        await afterLogin(r.user);
      }
    } catch (e) {
      $('#auth-msg').textContent = e.message;
      $('#auth-msg').style.color = 'var(--danger)';
    }
  };

  $('#lnk-rules').onclick = (e) => { e.preventDefault(); openModal('#modal-rules'); };
  $('#btn-rules').onclick = () => openModal('#modal-rules');
  $$('.modal-close').forEach((b) => (b.onclick = () => closeModal(b)));

  $('#btn-register').onclick = async () => {
    const username = $('#inp-username').value.trim().toLowerCase();
    const agreed = $('#chk-rules').checked;
    $('#register-msg').textContent = '';
    if (!agreed) return ($('#register-msg').textContent = 'you must accept the house rules');
    $('#btn-register').disabled = true;
    try {
      const ident = await NC.generateIdentity();
      const r = await api('/api/auth/register', {
        method: 'POST',
        body: {
          pendingToken: S.pendingToken,
          username,
          agreedRules: true,
          ecdhPub: ident.pub,
          ecdhPrivWrapped: ident.privWrapped,
        },
      });
      S.accountSecret = ident.accountSecret;
      localStorage.setItem('nc_secret', ident.accountSecret);
      $('#recovery-out').value = ident.accountSecret;
      $('#recovery-warn').textContent = '';
      openModal('#modal-recovery');
      $('#btn-save-recovery').onclick = async () => {
        if ($('#recovery-warn').textContent.includes('type')) return;
        closeModal($('#modal-recovery'));
        await afterLogin(r.user);
      };
      await afterLogin(r.user, { keepAuthScreen: true });
    } catch (e) {
      $('#register-msg').textContent = e.message;
    } finally {
      $('#btn-register').disabled = false;
    }
  };

  $('#btn-copy-recovery').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('#recovery-out').value);
      toast('copied');
    } catch {
      $('#recovery-out').select();
      toast('press Ctrl+C / Cmd+C');
    }
  };

  function askRecovery() {
    return new Promise((resolve) => {
      S.recoveryResolve = resolve;
      $('#recovery-in').value = '';
      $('#ask-recovery-msg').textContent = '';
      openModal('#modal-ask-recovery');
    });
  }

  $('#btn-do-recovery').onclick = async () => {
    const val = $('#recovery-in').value.trim();
    if (!val || !S.user || !S.user.ecdhPrivWrapped) return;
    try {
      S.myPriv = await NC.loadPrivateKey(S.user.ecdhPrivWrapped, val);
      S.accountSecret = val;
      localStorage.setItem('nc_secret', val);
      closeModal($('#modal-ask-recovery'));
      toast('private chats unlocked');
      S.recoveryResolve && S.recoveryResolve(true);
      S.recoveryResolve = null;
    } catch {
      $('#ask-recovery-msg').textContent = 'wrong recovery key';
    }
  };

  $('#btn-skip-recovery').onclick = () => {
    closeModal($('#modal-ask-recovery'));
    S.recoveryResolve && S.recoveryResolve(false);
    S.recoveryResolve = null;
  };

  async function afterLogin(user, opts = {}) {
    S.user = user;
    // fetch config (master pub, giphy flag)
    try {
      const m = await api('/api/me');
      S.masterPub = m.masterPub;
      S.giphy = m.giphy;
      S.user = m.user;
    } catch { /* offline-ish; continue */ }

    // unlock private key
    if (S.user.ecdhPrivWrapped) {
      if (S.accountSecret) {
        try {
          S.myPriv = await NC.loadPrivateKey(S.user.ecdhPrivWrapped, S.accountSecret);
        } catch {
          S.myPriv = null;
        }
      }
      if (!S.myPriv) {
        if (opts.keepAuthScreen) {
          // registering: secret already saved, key loaded above (should succeed)
        } else {
          const ok = await askRecovery();
          if (!ok) toast('private chats stay locked until you enter your recovery key');
        }
      }
    }

    if (opts.keepAuthScreen) return;
    await enterChat();
  }

  async function enterChat() {
    show('#screen-chat');
    $('#whoami').innerHTML = `signed in as <b>${esc(S.user.username)}</b>${
      S.myPriv ? '' : '<br/><span style="color:var(--danger)">🔒 private chats locked</span>'
    }`;
    $('#btn-admin').classList.remove('hidden');
    await loadCommunity();
    await loadConvs();
    S.active = { type: 'community' };
    renderAll();
    startPolling();
  }

  $('#btn-logout').onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* noop */ }
    location.reload();
  };

  // ---------- sidebar ----------
  $('#btn-sidebar').onclick = () => {
    $('#sidebar').classList.toggle('open');
    $('#sidebar-backdrop').classList.toggle('show');
  };
  $('#sidebar-backdrop').onclick = () => {
    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.remove('show');
  };
  function closeSidebar() {
    $('#sidebar').classList.remove('open');
    $('#sidebar-backdrop').classList.remove('show');
  }

  $('#nav-community').onclick = () => {
    S.active = { type: 'community' };
    $('#channel-title').textContent = '🌍 Community';
    $$('.nav-item, .dm-item').forEach((el) => el.classList.remove('active'));
    $('#nav-community').classList.add('active');
    renderAll();
    closeSidebar();
  };

  // ---------- data loading ----------
  async function loadCommunity() {
    const r = await api('/api/community/messages?since=0');
    S.community = r.messages;
    if (r.messages.length) S.communitySince = r.messages[r.messages.length - 1].id;
  }

  async function loadConvs() {
    const r = await api('/api/dm');
    S.convs = r.conversations;
    renderConvList();
  }

  async function openDm(conv) {
    S.active = { type: 'dm', id: conv.id, peer: conv.peer, dek: conv.dek || null };
    if (!S.active.dek && conv.wrapped && S.myPriv) {
      try {
        S.active.dek = new Uint8Array(await NC.unwrapDEK(conv.wrapped, S.myPriv, conv.id));
        conv.dek = S.active.dek;
      } catch { /* locked */ }
    }
    if (!S.dmMsgs[conv.id]) {
      S.dmMsgs[conv.id] = [];
      S.dmSince[conv.id] = 0;
      try {
        const r = await api(`/api/dm/${conv.id}/messages?since=0`);
        S.dmMsgs[conv.id] = r.messages;
        if (r.messages.length) S.dmSince[conv.id] = r.messages[r.messages.length - 1].id;
      } catch (e) { toast(e.message); }
    }
    $('#channel-title').textContent = `🔒 ${conv.peer.username}`;
    $$('.nav-item, .dm-item').forEach((el) => el.classList.remove('active'));
    const el = document.querySelector(`.dm-item[data-id="${conv.id}"]`);
    if (el) el.classList.add('active');
    renderAll();
    closeSidebar();
  }

  function renderConvList() {
    const box = $('#dm-list');
    box.innerHTML = '';
    if (!S.convs.length) {
      box.innerHTML = '<div class="muted small" style="padding:6px">no private chats yet</div>';
      return;
    }
    for (const c of S.convs) {
      const div = document.createElement('div');
      div.className = 'dm-item' + (S.active && S.active.id === c.id ? ' active' : '');
      div.dataset.id = c.id;
      div.innerHTML = `<div style="min-width:0"><div class="peer">🔒 ${esc(c.peer.username)}</div>
        <div class="last">${c.last ? (c.last.sender_id === S.user.id ? 'you: ' : '') + 'encrypted message' : 'start talking'}</div></div>`;
      div.onclick = () => openDm(c);
      box.appendChild(div);
    }
  }

  // ---------- user search / new DM ----------
  let searchTimer = null;
  $('#inp-user-search').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = $('#inp-user-search').value.trim();
      const box = $('#user-results');
      box.innerHTML = '';
      if (!q) return;
      try {
        const r = await api(`/api/users?q=${encodeURIComponent(q)}`);
        for (const u of r.users) {
          const div = document.createElement('div');
          div.className = 'user-result';
          div.innerHTML = `<span>${esc(u.username)}</span><span class="muted">start 🔒</span>`;
          div.onclick = () => startDm(u);
          box.appendChild(div);
        }
        if (!r.users.length) box.innerHTML = '<div class="muted small">no users found</div>';
      } catch (e) { /* ignore */ }
    }, 300);
  };

  async function startDm(peer) {
    try {
      if (!S.masterPub) {
        const m = await api('/api/me');
        S.masterPub = m.masterPub;
      }
      if (!S.masterPub) {
        return toast('the admin must generate the master key first (⚙ → Master key)');
      }
      if (!S.myPriv) return toast('unlock your recovery key first to use private chats');
      const r = await api('/api/dm', { method: 'POST', body: { peerId: peer.id } });
      const conv = r.conversation;
      if (!conv.wrapped) {
        // we are the creator (or orphaned conv): generate DEK and wrap for everyone
        const dek = NC.newDEK();
        const wrapped = await NC.wrapDEK(dek, S.user.ecdhPub, conv.id);
        const peerWrapped = await NC.wrapDEK(dek, conv.peer.ecdhPub, conv.id);
        const masterWrapped = await NC.wrapDEK(dek, S.masterPub, conv.id);
        await api(`/api/dm/${conv.id}/keys`, {
          method: 'POST',
          body: { wrapped, peerWrapped, masterWrapped },
        });
        conv.wrapped = wrapped;
        conv.dek = dek;
      }
      await loadConvs();
      const fresh = S.convs.find((c) => c.id === conv.id) || { ...conv, peer: conv.peer };
      fresh.dek = conv.dek || fresh.dek;
      if (!S.convs.find((c) => c.id === conv.id)) S.convs.push(fresh);
      await openDm(fresh);
      $('#inp-user-search').value = '';
      $('#user-results').innerHTML = '';
    } catch (e) {
      toast(e.message);
    }
  }

  // ---------- rendering ----------
  function renderAll() {
    renderMsgs();
    renderConvList();
  }

  function renderMsgs() {
    const el = $('#msg-list');
    el.innerHTML = '';
    const list = S.active && S.active.type === 'dm' ? S.dmMsgs[S.active.id] || [] : S.community;
    if (!list.length) {
      el.innerHTML = '<div class="empty">no messages yet — say hi 👋</div>';
      return;
    }
    for (const m of list) el.appendChild(renderMsg(m));
    el.scrollTop = el.scrollHeight;
  }

  function renderMsg(m) {
    const isDm = S.active && S.active.type === 'dm';
    const mine = m.sender_id === S.user.id;
    const row = document.createElement('div');
    row.className = 'msg-row' + (mine ? ' mine' : '');
    const av = document.createElement('div');
    av.className = 'avatar';
    av.textContent = (m.username || '?').slice(0, 1).toUpperCase();
    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<span class="who">${esc(m.username || 'unknown')}</span><span>${fmtTime(m.created_at)}</span>`;
    bubble.appendChild(meta);

    if (m.deleted) {
      const t = document.createElement('div');
      t.className = 'tombstone';
      t.textContent = 'message deleted by admin';
      bubble.appendChild(t);
      row.append(av, bubble);
      return row;
    }

    const body = document.createElement('div');
    body.className = 'text';
    bubble.appendChild(body);

    if (!isDm) {
      if (m.body) body.textContent = m.body;
      if (m.media_id) bubble.appendChild(mediaEl(m.media_id, null, null));
      if (m.caption) {
        const c = document.createElement('div');
        c.className = 'caption';
        c.textContent = m.caption;
        bubble.appendChild(c);
      }
    } else {
      // encrypted DM
      const dek = S.active.dek;
      if (!dek) {
        body.innerHTML = '<span class="enc-fail">🔒 locked — enter your recovery key</span>';
      } else if (m.body) {
        NC.decryptObject(m.body, dek, S.active.id)
          .then((obj) => { if (obj.t) body.textContent = obj.t; })
          .catch(() => { body.innerHTML = '<span class="enc-fail">🔒 cannot decrypt</span>'; });
      }
      if (m.media_id) bubble.appendChild(mediaEl(m.media_id, dek, S.active.id));
    }

    // actions: report / delete
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    if (!mine && !m.deleted) {
      const rep = document.createElement('button');
      rep.textContent = 'report';
      rep.onclick = async () => {
        try {
          await api('/api/reports', { method: 'POST', body: { messageId: m.id, reason: 'user report' } });
          toast('reported to admins');
        } catch (e) { toast(e.message); }
      };
      actions.appendChild(rep);
    }
    if (mine && !isDm) {
      const del = document.createElement('button');
      del.textContent = 'delete';
      del.onclick = async () => {
        try {
          await api(`/api/messages/${m.id}`, { method: 'DELETE' });
          m.deleted = 1;
          renderAll();
        } catch (e) { toast(e.message); }
      };
      actions.appendChild(del);
    }
    if (actions.children.length) bubble.appendChild(actions);

    row.append(av, bubble);
    return row;
  }

  function mediaEl(mediaId, dek, aad) {
    const key = `${dek ? 'e' : 'p'}:${mediaId}`;
    if (dek) {
      const cached = S.mediaCache.get(mediaId + aad);
      if (cached) return imgOrVideo(cached.url, cached.kind, cached.name);
      const holder = document.createElement('div');
      holder.className = 'muted small';
      holder.textContent = '🔓 decrypting…';
      (async () => {
        try {
          const res = await fetch(`/api/media/${mediaId}`);
          if (!res.ok) throw new Error('fetch failed');
          const buf = await res.arrayBuffer();
          const ct = res.headers.get('content-type') || '';
          const plain = await NC.decryptFile(buf, dek, aad);
          const blob = new Blob([plain], { type: ct });
          const url = URL.createObjectURL(blob);
          const kind = ct.startsWith('video/') ? 'video' : 'image';
          S.mediaCache.set(mediaId + aad, { url, kind });
          holder.replaceWith(imgOrVideo(url, kind));
        } catch {
          holder.textContent = '🔒 cannot decrypt media';
          holder.className = 'enc-fail';
        }
      })();
      return holder;
    }
    return imgOrVideo(`/api/media/${mediaId}`);
  }

  function imgOrVideo(url, kindHint) {
    const isVideo = kindHint === 'video' || /\.(mp4|webm)(\?|$)/.test(url);
    if (isVideo) {
      const v = document.createElement('video');
      v.className = 'media';
      v.src = url;
      v.controls = true;
      v.preload = 'metadata';
      return v;
    }
    const img = document.createElement('img');
    img.className = 'media';
    img.loading = 'lazy';
    img.src = url;
    img.onclick = () => window.open(url, '_blank');
    return img;
  }

  // ---------- polling ----------
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(poll, 2500);
  }
  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function poll() {
    if (S.closed || document.hidden || !S.user) return;
    S.pollTick++;
    try {
      if (S.active && S.active.type === 'dm') {
        const id = S.active.id;
        const r = await api(`/api/dm/${id}/messages?since=${S.dmSince[id] || 0}`);
        if (merge(S.dmMsgs[id] || (S.dmMsgs[id] = []), r.messages)) {
          S.dmSince[id] = Math.max(S.dmSince[id] || 0, ...r.messages.map((m) => m.id), 0);
          if (S.active.id === id) renderMsgs();
        }
      } else {
        const r = await api(`/api/community/messages?since=${S.communitySince}`);
        if (merge(S.community, r.messages)) {
          S.communitySince = Math.max(S.communitySince, ...r.messages.map((m) => m.id), 0);
          renderMsgs();
        }
      }
      if (S.pollTick % 4 === 0) await loadConvs();
    } catch (e) {
      if (e.status === 401) location.reload();
      // transient errors: keep polling
    }
  }

  function merge(list, incoming) {
    let changed = false;
    for (const m of incoming) {
      const i = list.findIndex((x) => x.id === m.id);
      if (m.deleted) {
        if (i >= 0) { list.splice(i, 1); changed = true; }
        continue;
      }
      if (i >= 0) {
        if (JSON.stringify(list[i]) !== JSON.stringify(m)) { list[i] = m; changed = true; }
      } else {
        list.push(m);
        changed = true;
      }
    }
    if (changed) list.sort((a, b) => a.id - b.id);
    return changed;
  }

  // ---------- composer ----------
  const EMOJIS = ('😀 😁 😂 🤣 😅 😊 😍 😘 😜 🤪 🤔 🤨 😐 😴 🥳 😎 🤓 🥸 😇 🥰 😵 😱 🤯 😤 😭 😂 👍 👎 👌 🤌 ✌️ 🤞 🫶 👏 🙏 💪 🔥 ✨ 🎉 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 ❤️‍🔥 🌙 ⭐ 🌟 💫 ☀️ 🌈 🐱 🐶 🐻 🦊 🐸 🦁 🐼 🐵 🍕 🍔 🍟 🌮 🍜 🍰 🧁 🍩 ☕ 🍺 🎮 🎯 ⚽ 🏀 🎵 🎸 📚 ✈️ 🚗 🏠 💻 📱 ⏰ 💡 🎂 🎁 🎈 🎄 🎃 💯 🚫 ❗ ❓ ⚠️ 🔒 🔑 ✅ ❌ ⏳ 💤 🤫 🤐 🗣️ 💬 👀 🤝 🫡 🫂').split(' ');

  function buildEmojiPicker() {
    const box = $('#pop-emoji');
    box.innerHTML = '';
    for (const e of EMOJIS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = e;
      b.onclick = () => {
        const ta = $('#inp-msg');
        const start = ta.selectionStart;
        ta.value = ta.value.slice(0, start) + e + ta.value.slice(ta.selectionEnd);
        ta.selectionStart = ta.selectionEnd = start + e.length;
        ta.focus();
      };
      box.appendChild(b);
    }
  }

  $('#btn-emoji').onclick = () => {
    $('#pop-gif').classList.add('hidden');
    $('#pop-emoji').classList.toggle('hidden');
  };

  $('#btn-attach').onclick = () => $('#file-input').click();
  $('#file-input').onchange = () => {
    const f = $('#file-input').files[0];
    if (!f) return;
    S.pendingFile = f;
    const prev = $('#attach-preview');
    prev.classList.remove('hidden');
    prev.innerHTML = '';
    const label = document.createElement('span');
    label.textContent = `📎 ${f.name} (${Math.round(f.size / 1024)} KB)`;
    const cancel = document.createElement('button');
    cancel.className = 'btn link';
    cancel.textContent = 'remove';
    cancel.onclick = () => { S.pendingFile = null; $('#file-input').value = ''; prev.classList.add('hidden'); };
    prev.append(label, cancel);
    if (f.type.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = URL.createObjectURL(f);
      prev.prepend(img);
    }
  };

  // GIF search (optional, needs GIPHY_API_KEY)
  $('#btn-gif').onclick = async () => {
    $('#pop-emoji').classList.add('hidden');
    const pop = $('#pop-gif');
    pop.classList.toggle('hidden');
    if (!pop.classList.contains('hidden') && !$('#gif-results').children.length) {
      if (!S.giphy) { $('#gif-results').innerHTML = '<div class="muted small">gif search not configured</div>'; return; }
      $('#inp-gif').focus();
    }
  };
  let gifTimer = null;
  $('#inp-gif').oninput = () => {
    clearTimeout(gifTimer);
    gifTimer = setTimeout(async () => {
      const q = $('#inp-gif').value.trim();
      if (!q) return;
      try {
        const r = await api(`/api/gif/search?q=${encodeURIComponent(q)}`);
        const box = $('#gif-results');
        box.innerHTML = '';
        for (const g of r.gifs) {
          const img = document.createElement('img');
          img.src = g.preview || g.url;
          img.title = g.title;
          img.onclick = () => sendGif(g.url);
          box.appendChild(img);
        }
      } catch { /* ignore */ }
    }, 400);
  };

  async function sendGif(url) {
    $('#pop-gif').classList.add('hidden');
    try {
      if (S.active && S.active.type === 'dm') {
        if (!S.active.dek) return toast('unlock private chats first');
        // import server-side, then re-encrypt for the DM
        const imp = await api('/api/media/import', { method: 'POST', body: { url } });
        const res = await fetch(`/api/media/${imp.id}`);
        if (!res.ok) throw new Error('gif import failed');
        const buf = await res.arrayBuffer();
        const enc = await NC.encryptFile(buf, S.active.dek, S.active.id);
        const mediaId = await uploadRaw(enc, 'image/gif', 'gif.gif', true);
        const body = await NC.encryptObject(S.active.dek, S.active.id, { t: '' });
        await api(`/api/dm/${S.active.id}/messages`, { method: 'POST', body: { body, mediaId } });
      } else {
        const imp = await api('/api/media/import', { method: 'POST', body: { url } });
        await api('/api/community/messages', { method: 'POST', body: { body: '', mediaId: imp.id, caption: 'gif' } });
      }
      $('#gif-results').innerHTML = '';
      $('#inp-gif').value = '';
      toast('sent');
      poll();
    } catch (e) {
      toast(e.message);
    }
  }

  $('#btn-send').onclick = sendMsg;
  $('#inp-msg').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMsg();
    }
  });

  async function sendMsg() {
    const text = $('#inp-msg').value.trim();
    const file = S.pendingFile;
    if (!text && !file) return;
    if (!S.user) return;
    const btn = $('#btn-send');
    btn.disabled = true;
    try {
      if (S.active && S.active.type === 'dm') {
        if (!S.active.dek) throw new Error('private chat is locked');
        let mediaId = null;
        if (file) {
          if (file.size > 20 * 1024 * 1024) throw new Error('max 20MB for private media');
          const buf = await file.arrayBuffer();
          const enc = await NC.encryptFile(buf, S.active.dek, S.active.id);
          mediaId = await uploadRaw(enc, file.type || 'application/octet-stream', file.name, true);
        }
        const body = await NC.encryptObject(S.active.dek, S.active.id, { t: text });
        await api(`/api/dm/${S.active.id}/messages`, { method: 'POST', body: { body, mediaId } });
      } else {
        let mediaId = null;
        if (file) {
          mediaId = await uploadRaw(file, file.type || 'application/octet-stream', file.name, false);
        }
        await api('/api/community/messages', { method: 'POST', body: { body: text, mediaId, caption: '' } });
      }
      $('#inp-msg').value = '';
      $('#inp-msg').style.height = 'auto';
      clearAttachment();
      await poll();
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function uploadRaw(data, contentType, name, encrypted) {
    const res = await fetch('/api/media', {
      method: 'POST',
      headers: { 'content-type': contentType, 'x-name': name || 'file', 'x-encrypted': encrypted ? '1' : '0' },
      body: data,
      credentials: 'same-origin',
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || 'upload failed');
    return j.id;
  }

  function clearAttachment() {
    S.pendingFile = null;
    $('#file-input').value = '';
    $('#attach-preview').classList.add('hidden');
    $('#attach-preview').innerHTML = '';
  }

  // ---------- admin panel ----------
  $('#btn-admin').onclick = () => {
    openModal('#modal-admin');
    if (S.adminKey) {
      $('#admin-lock').classList.add('hidden');
      $('#admin-body').classList.remove('hidden');
      adminTab('status');
    } else {
      $('#admin-lock').classList.remove('hidden');
      $('#admin-body').classList.add('hidden');
      $('#inp-admin-key').focus();
    }
  };

  $('#btn-admin-unlock').onclick = async () => {
    S.adminKey = $('#inp-admin-key').value.trim();
    try {
      await adminApi('/api/admin/status');
      sessionStorage.setItem('nc_admin', S.adminKey);
      $('#admin-lock').classList.add('hidden');
      $('#admin-body').classList.remove('hidden');
      adminTab('status');
    } catch (e) {
      $('#admin-lock-msg').textContent = e.message;
      S.adminKey = '';
    }
  };

  $$('#admin-tabs .tab').forEach((t) => (t.onclick = () => adminTab(t.dataset.tab)));

  async function adminTab(tab) {
    $$('#admin-tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    const box = $('#admin-content');
    box.innerHTML = 'loading…';
    try {
      if (tab === 'status') {
        const s = await adminApi('/api/admin/status');
        box.innerHTML = `
          <div class="admin-grid">
            <div class="stat"><div class="n">${s.users}</div><div class="l">users</div></div>
            <div class="stat"><div class="n">${s.communityMessages}</div><div class="l">community msgs</div></div>
            <div class="stat"><div class="n">${s.conversations}</div><div class="l">private chats</div></div>
            <div class="stat"><div class="n">${s.openReports}</div><div class="l">open reports</div></div>
          </div>
          <div class="muted small">server: <b style="color:${s.open ? 'var(--accent2)' : 'var(--danger)'}">${s.open ? 'OPEN' : 'CLOSED'}</b>
          · email provider: ${s.providers.email} · sms: ${s.providers.sms} · dev mode: ${s.providers.devMode}</div>
          <div class="muted small">master key: ${s.hasMasterPub ? '✅ published' : '❌ not generated yet — private chats are blocked until you do (Master key tab)'}</div>`;
      } else if (tab === 'schedule') {
        const s = await adminApi('/api/admin/status');
        const sc = s.schedule;
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        box.innerHTML = `
          <p class="muted">When the server is closed, everyone (except you, via this panel) gets a "server closed" screen.</p>
          <div class="admin-row"><label>Timezone</label><input id="ad-tz" type="text" value="${esc(sc.tz)}" style="max-width:220px"></div>
          <div class="admin-row"><label>Opens</label><input id="ad-open" type="text" value="${esc(sc.open)}" placeholder="HH:MM" style="max-width:110px">
            <label>Closes</label><input id="ad-close" type="text" value="${esc(sc.close)}" placeholder="HH:MM" style="max-width:110px"></div>
          <div class="admin-row daypick">${dayNames.map((d, i) => `<label><input type="checkbox" value="${i}" ${sc.days.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div>
          <div class="admin-row"><label>Override</label>
            <select id="ad-force" style="max-width:160px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:8px">
              <option value="" ${sc.force === null ? 'selected' : ''}>follow schedule</option>
              <option value="open" ${sc.force === 'open' ? 'selected' : ''}>force OPEN</option>
              <option value="closed" ${sc.force === 'closed' ? 'selected' : ''}>force CLOSED</option>
            </select></div>
          <div class="row"><button id="ad-save-schedule" class="btn primary">Save hours</button>
          <span id="ad-schedule-msg" class="msg"></span></div>`;
        $('#ad-save-schedule').onclick = async () => {
          try {
            const days = $$('.daypick input:checked').map((c) => parseInt(c.value, 10));
            const force = $('#ad-force').value || null;
            await adminApi('/api/admin/schedule', {
              method: 'POST',
              body: { tz: $('#ad-tz').value, open: $('#ad-open').value, close: $('#ad-close').value, days, force },
            });
            $('#ad-schedule-msg').style.color = 'var(--accent2)';
            $('#ad-schedule-msg').textContent = 'saved ✓';
          } catch (e) {
            $('#ad-schedule-msg').textContent = e.message;
          }
        };
      } else if (tab === 'keys') {
        const s = await adminApi('/api/admin/status');
        box.innerHTML = `
          <p class="muted">Invite keys people must enter before they can even request an OTP.</p>
          <div class="admin-row"><input id="ad-newkey" type="text" placeholder="new invite key (min 6 chars)" style="max-width:320px">
            <button id="ad-addkey" class="btn primary">Add</button></div>
          <div class="admin-list">${s.accessKeys.map((k) => `<div class="item"><code>${esc(k)}</code><button class="btn danger" data-key="${esc(k)}">revoke</button></div>`).join('') || '<div class="muted small">none configured (the wrangler secret ACCESS_KEY still works)</div>'}</div>
          <div class="row"><button id="ad-genkey" class="btn">generate a random key</button><span id="ad-keys-msg" class="msg"></span></div>`;
        $('#ad-genkey').onclick = () => {
          const bytes = crypto.getRandomValues(new Uint8Array(8));
          $('#ad-newkey').value = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
        };
        $('#ad-addkey').onclick = async () => {
          try {
            await adminApi('/api/admin/access-keys', { method: 'POST', body: { key: $('#ad-newkey').value.trim() } });
            adminTab('keys');
          } catch (e) { $('#ad-keys-msg').textContent = e.message; }
        };
        $$('.admin-list .btn.danger').forEach((b) => (b.onclick = async () => {
          try {
            await adminApi('/api/admin/access-keys', { method: 'DELETE', body: { key: b.dataset.key } });
            adminTab('keys');
          } catch (e) { toast(e.message); }
        }));
      } else if (tab === 'reports') {
        const r = await adminApi('/api/admin/reports');
        box.innerHTML = `<div class="admin-list">${r.reports.map((rep) => `
          <div class="item" style="flex-direction:column;align-items:stretch">
            <div><b>#${rep.message_id}</b> by ${esc(rep.sender || '?')} in ${rep.channel === 'community' ? 'community' : 'private chat'}
            · reported by ${esc(rep.reporter || '?')} · ${rep.handled ? 'handled' : '<b style="color:var(--danger)">open</b>'}</div>
            <div class="muted small">${esc(rep.body || rep.media_id || '(media/encrypted)')}</div>
            <div class="row">
              <button class="btn danger" data-del="${rep.message_id}">delete message</button>
              <button class="btn" data-handle="${rep.id}">mark handled</button>
            </div>
          </div>`).join('') || '<div class="muted">no reports</div>'}</div>`;
        $$('[data-del]').forEach((b) => (b.onclick = async () => {
          try { await adminApi('/api/admin/messages', { method: 'DELETE', body: { id: parseInt(b.dataset.del, 10) } }); toast('deleted'); adminTab('reports'); }
          catch (e) { toast(e.message); }
        }));
        $$('[data-handle]').forEach((b) => (b.onclick = async () => {
          try { await adminApi('/api/admin/reports/handle', { method: 'POST', body: { id: parseInt(b.dataset.handle, 10) } }); adminTab('reports'); }
          catch (e) { toast(e.message); }
        }));
      } else if (tab === 'users') {
        box.innerHTML = `
          <div class="admin-row"><input id="ad-userq" type="text" placeholder="search username…" style="max-width:260px"><button id="ad-usersearch" class="btn">Search</button></div>
          <div class="admin-list" id="ad-userlist"><div class="muted small">loading…</div></div>`;
        const load = async () => {
          const q = $('#ad-userq').value.trim();
          const r = await adminApi(`/api/admin/users?q=${encodeURIComponent(q)}`);
          $('#ad-userlist').innerHTML = r.users.map((u) => `
            <div class="item"><span>${esc(u.username)} <span class="muted small">${esc(u.identity)}</span>${u.banned ? ' <b style="color:var(--danger)">BANNED</b>' : ''}</span>
            <button class="btn ${u.banned ? '' : 'danger'}" data-uid="${u.id}" data-banned="${u.banned ? 1 : 0}">${u.banned ? 'unban' : 'ban'}</button></div>`).join('') || '<div class="muted">no users</div>';
          $$('#ad-userlist [data-uid]').forEach((b) => (b.onclick = async () => {
            try {
              await adminApi('/api/admin/users/ban', { method: 'POST', body: { userId: b.dataset.uid, banned: b.dataset.banned !== '1' } });
              load();
            } catch (e) { toast(e.message); }
          }));
        };
        $('#ad-usersearch').onclick = load;
        await load();
      } else if (tab === 'rules') {
        const r = await adminApi('/api/admin/blocklist');
        box.innerHTML = `
          <p class="muted">Community messages containing any of these (case-insensitive) are rejected. Private chats are end-to-end encrypted and cannot be scanned — that's what reports + bans are for.</p>
          <textarea id="ad-block" class="mono" rows="6" placeholder="one term per line">${esc(r.blocklist.join('\n'))}</textarea>
          <div class="row"><button id="ad-blocksave" class="btn primary">Save blocklist</button><span id="ad-block-msg" class="msg"></span></div>`;
        $('#ad-blocksave').onclick = async () => {
          try {
            const list = $('#ad-block').value.split('\n').map((s) => s.trim()).filter(Boolean);
            await adminApi('/api/admin/blocklist', { method: 'POST', body: { blocklist: list } });
            $('#ad-block-msg').style.color = 'var(--accent2)';
            $('#ad-block-msg').textContent = 'saved ✓';
          } catch (e) { $('#ad-block-msg').textContent = e.message; }
        };
      } else if (tab === 'master') {
        const s = await adminApi('/api/admin/status');
        box.innerHTML = `
          <p class="muted">The <b>master key</b> is a keypair you generate here. Only its public half is stored on the server — every private conversation wraps its key to it. Your private half never leaves this browser (save it offline!). The server cannot decrypt anything without it.</p>
          ${s.hasMasterPub ? `
            <div class="muted small">✅ master public key published</div>
            <div class="row"><button id="ad-rotate" class="btn danger">generate NEW master key</button></div>
            <p class="muted small">Rotating makes conversations wrapped to the old key unreadable with the new one (old key can still decrypt them if you kept it).</p>
            <label>Load master private key for this session (paste):</label>
            <textarea id="ad-masterpaste" class="mono" rows="3" placeholder="paste master private key (base64)"></textarea>
            <div class="row"><button id="ad-masterload" class="btn primary">Load for Decrypt tab</button><span id="ad-master-msg" class="msg"></span></div>
          ` : `
            <div class="muted small">❌ no master key yet — private chats are disabled until you generate one</div>
            <div class="row"><button id="ad-genmaster" class="btn primary">Generate master key now</button></div>
          `}`;
        const gen = async () => {
          if (!confirm('Generate a new master key? Save the private key somewhere safe — it is shown ONCE.')) return;
          const k = await NC.generateMaster();
          await adminApi('/api/admin/master', { method: 'POST', body: { pub: k.pub } });
          S.masterPriv = k.priv;
          sessionStorage.setItem('nc_master', k.priv);
          box.innerHTML = `
            <h3>🔑 Copy your master private key NOW</h3>
            <p class="muted">This is shown once. Store it offline (password manager, paper). Without it nobody — including you — can ever decrypt the private chats.</p>
            <textarea class="mono" rows="4" readonly>${esc(k.priv)}</textarea>
            <div class="row"><button id="ad-copymaster" class="btn">Copy</button><button id="ad-madmaster" class="btn primary">I saved it</button></div>`;
          $('#ad-copymaster').onclick = () => { navigator.clipboard.writeText(k.priv).then(() => toast('copied')); };
          $('#ad-madmaster').onclick = () => { adminTab('master'); toast('master key published'); };
        };
        if ($('#ad-genmaster')) $('#ad-genmaster').onclick = gen;
        if ($('#ad-rotate')) $('#ad-rotate').onclick = gen;
        if ($('#ad-masterload')) $('#ad-masterload').onclick = async () => {
          try {
            const priv = $('#ad-masterpaste').value.trim();
            await NC.loadMasterPriv(priv); // validates
            S.masterPriv = priv;
            sessionStorage.setItem('nc_master', priv);
            $('#ad-master-msg').style.color = 'var(--accent2)';
            $('#ad-master-msg').textContent = 'loaded ✓ — open the Decrypt tab';
          } catch {
            $('#ad-master-msg').textContent = 'invalid key';
          }
        };
      } else if (tab === 'decrypt') {
        if (!S.masterPriv) {
          box.innerHTML = `<p class="muted">Load your master private key first (Master key tab).</p>`;
          return;
        }
        let masterKey;
        try { masterKey = await NC.loadMasterPriv(S.masterPriv); }
        catch { box.innerHTML = '<p class="msg">stored master key invalid — paste it again</p>'; return; }
        const r = await adminApi('/api/admin/convs');
        box.innerHTML = `
          <p class="muted">Pick a conversation. Decryption happens entirely in your browser with your master key — the server only ever had ciphertext.</p>
          <div class="admin-list">${r.conversations.map((c) => `
            <div class="item"><span>🔒 ${esc(c.username_a)} ↔ ${esc(c.username_b)} <span class="muted small">${new Date(c.created_at).toLocaleDateString()}</span></span>
            <button class="btn" data-conv="${c.id}" data-mw="${c.master_wrapped ? 1 : 0}">decrypt</button></div>`).join('') || '<div class="muted">no conversations</div>'}</div>
          <div id="ad-decrypt-out"></div>`;
        $$('[data-conv]').forEach((b) => (b.onclick = async () => {
          const out = $('#ad-decrypt-out');
          out.innerHTML = 'unwrapping…';
          try {
            if (b.dataset.mw !== '1') throw new Error('no master wrap on this conversation (created before master key)');
            const data = await adminApi(`/api/admin/convs/${b.dataset.conv}`);
            const dek = new Uint8Array(await NC.unwrapDEK(data.masterWrapped, masterKey, b.dataset.conv));
            const parts = [];
            for (const m of data.messages) {
              if (m.deleted || !m.body) { parts.push(`<div class="decrypted muted">#${m.id} (deleted/empty)</div>`); continue; }
              try {
                const obj = await NC.decryptObject(m.body, dek, b.dataset.conv);
                const mediaBtn = m.media_id
                  ? `<br><button class="btn link" data-media="${esc(m.media_id)}">🔓 decrypt attached media</button><span class="media-out"></span>`
                  : '';
                parts.push(`<div class="decrypted"><b>${esc(m.username || m.sender_id)}</b> <span class="muted small">${fmtTime(m.created_at)}</span><br>${esc(obj.t || '(no text)')}${mediaBtn}</div>`);
              } catch {
                parts.push(`<div class="decrypted">🔒 #${m.id} failed</div>`);
              }
            }
            out.innerHTML = parts.join('') || '<div class="muted">no messages</div>';
            out.querySelectorAll('[data-media]').forEach((btn) => {
              btn.onclick = async () => {
                const holder = btn.nextElementSibling;
                holder.textContent = ' decrypting…';
                try {
                  const res = await fetch(`/api/media/${btn.dataset.media}`, { headers: { 'x-admin-key': S.adminKey } });
                  if (!res.ok) throw new Error('fetch failed');
                  const buf = await res.arrayBuffer();
                  const ct = res.headers.get('content-type') || 'application/octet-stream';
                  const plain = await NC.decryptFile(buf, dek, b.dataset.conv);
                  const url = URL.createObjectURL(new Blob([plain], { type: ct }));
                  holder.innerHTML = ct.startsWith('video/')
                    ? `<video src="${url}" controls style="max-height:200px;border-radius:6px"></video>`
                    : `<img src="${url}" style="max-height:200px;border-radius:6px"/>`;
                } catch {
                  holder.textContent = ' 🔒 failed';
                }
              };
            });
          } catch (e) {
            out.innerHTML = `<p class="msg">${esc(e.message)}</p>`;
          }
        }));
      }
    } catch (e) {
      box.innerHTML = `<p class="msg">${esc(e.message)}</p>`;
      if (e.status === 401) {
        S.adminKey = '';
        sessionStorage.removeItem('nc_admin');
        $('#admin-lock').classList.remove('hidden');
        $('#admin-body').classList.add('hidden');
      }
    }
  }

  // ---------- boot ----------
  async function boot() {
    buildEmojiPicker();
    $('#closed-refresh').onclick = () => location.reload();
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#pop-emoji') && !e.target.closest('#btn-emoji')) $('#pop-emoji').classList.add('hidden');
      if (!e.target.closest('#pop-gif') && !e.target.closest('#btn-gif')) $('#pop-gif').classList.add('hidden');
    });
    const h = await checkHealth(true);
    if (h && !h.open) return; // closed screen shown
    if (!h) { showAuth(); return; }
    try {
      const m = await api('/api/me');
      S.masterPub = m.masterPub;
      S.giphy = m.giphy;
      await afterLogin(m.user);
    } catch (e) {
      if (e.status === 401 || e.status === 403) showAuth();
      else if (e.status === 503) { /* closed handled in api() */ }
      else showAuth();
    }
    healthTimer = setInterval(() => checkHealth(true), 30000);
  }

  boot();
})();
