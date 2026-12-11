// nevertheless — private access-key gated community + E2E encrypted chats.
// Router / middleware.

import {
  json,
  err,
  getConfig,
  setConfig,
  DEFAULT_SCHEDULE,
  isOpenNow,
  nextOpenTime,
} from './lib.js';
import { currentUser, otpRequest, otpVerify, register, logout, me, publicUser } from './auth.js';
import {
  listCommunity,
  postCommunity,
  listDms,
  createDm,
  uploadDmKeys,
  listDmMessages,
  postDm,
  deleteMessage,
  searchUsers,
  reportMessage,
} from './chat.js';
import { uploadMedia, getMedia, gifSearch, importRemoteMedia } from './media.js';
import {
  requireAdmin,
  adminStatus,
  adminSchedule,
  adminAccessKeys,
  adminAccessKeyDelete,
  adminReports,
  adminHandleReport,
  adminDeleteMessage,
  adminUsers,
  adminBan,
  adminBlocklist,
  adminMaster,
  adminConvs,
  adminConvMessages,
  adminOtpSend,
} from './admin.js';

const OPEN_PATHS = new Set(['/api/health', '/api/auth/otp/request', '/api/auth/otp/verify', '/api/auth/register']);

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;

      // Static frontend (or SPA fallback)
      if (!path.startsWith('/api/')) {
        const asset = await env.ASSETS.fetch(request);
        if (asset.status !== 404) return asset;
        // SPA fallback: serve index.html for non-asset paths
        const idx = await env.ASSETS.fetch(new URL('/index.html', url.origin));
        return idx;
      }

      // Health / schedule gate
      if (path === '/api/health') {
        const schedule = await getConfig(env, 'schedule', DEFAULT_SCHEDULE);
        const state = isOpenNow(schedule);
        return json({
          ok: true,
          open: state.open,
          opensAt: state.open ? null : nextOpenTime(schedule),
          serverTime: Date.now(),
          schedule: { tz: schedule.tz, open: schedule.open, close: schedule.close, days: schedule.days, force: schedule.force },
        });
      }

      const isAdminPath = path.startsWith('/api/admin/');
      if (!isAdminPath && !OPEN_PATHS.has(path)) {
        const schedule = await getConfig(env, 'schedule', DEFAULT_SCHEDULE);
        const state = isOpenNow(schedule);
        if (!state.open) {
          return json(
            {
              error: 'server is closed right now',
              closed: true,
              opensAt: nextOpenTime(schedule),
            },
            503
          );
        }
      }

      // ---- auth (no session required) ----
      if (path === '/api/auth/otp/request' && request.method === 'POST') return otpRequest(env, request);
      if (path === '/api/auth/otp/verify' && request.method === 'POST') return otpVerify(env, request);
      if (path === '/api/auth/register' && request.method === 'POST') return register(env, request);

      // media download: session OR admin key (admin may browse without a user account)
      if (path.startsWith('/api/media/') && request.method === 'GET') {
        const adminHdr = request.headers.get('x-admin-key');
        const sessionOk = await currentUser(env, request);
        if (!sessionOk && !adminHdr) return err('not logged in', 401);
        return getMedia(env, request, path.slice('/api/media/'.length));
      }

      // ---- admin (ADMIN_KEY header; bypasses the schedule gate) ----
      if (isAdminPath) {
        const denied = await requireAdmin(env, request);
        if (denied) return denied;
        if (path === '/api/admin/status' && request.method === 'GET') return adminStatus(env);
        if (path === '/api/admin/schedule' && request.method === 'POST') return adminSchedule(env, request);
        if (path === '/api/admin/access-keys' && request.method === 'GET') return adminAccessKeys(env, request, url);
        if (path === '/api/admin/access-keys' && request.method === 'POST') return adminAccessKeys(env, request, url);
        if (path === '/api/admin/access-keys' && request.method === 'DELETE') return adminAccessKeyDelete(env, request);
        if (path === '/api/admin/reports' && request.method === 'GET') return adminReports(env);
        if (path === '/api/admin/reports/handle' && request.method === 'POST') return adminHandleReport(env, request);
        if (path === '/api/admin/messages' && request.method === 'DELETE') {
          const body = await request.json().catch(() => null);
          if (!body || !body.id) return err('id required');
          return adminDeleteMessage(env, body.id);
        }
        if (path === '/api/admin/users' && request.method === 'GET') return adminUsers(env, url);
        if (path === '/api/admin/users/ban' && request.method === 'POST') return adminBan(env, request);
        if (path === '/api/admin/blocklist' && (request.method === 'GET' || request.method === 'POST')) {
          return adminBlocklist(env, request);
        }
        if (path === '/api/admin/master' && (request.method === 'GET' || request.method === 'POST')) {
          return adminMaster(env, request);
        }
        if (path === '/api/admin/convs' && request.method === 'GET') return adminConvs(env);
        if (path.startsWith('/api/admin/convs/') && request.method === 'GET') {
          return adminConvMessages(env, path.slice('/api/admin/convs/'.length));
        }
        if (path === '/api/admin/otp' && request.method === 'POST') return adminOtpSend(env, request);
        return err('not found', 404);
      }

      // ---- everything below needs a session ----
      const user = await currentUser(env, request);
      if (!user) return err('not logged in', 401);

      if (path === '/api/auth/logout' && request.method === 'POST') return logout(env, request);
      if (path === '/api/me' && request.method === 'GET') return me(env, request);

      if (path === '/api/community/messages' && request.method === 'GET') return listCommunity(env, request, user, url);
      if (path === '/api/community/messages' && request.method === 'POST') return postCommunity(env, request, user);

      if (path === '/api/users' && request.method === 'GET') return searchUsers(env, user, url);

      if (path === '/api/dm' && request.method === 'GET') return listDms(env, request, user);
      if (path === '/api/dm' && request.method === 'POST') return createDm(env, request, user);
      if (path.startsWith('/api/dm/') && path.endsWith('/keys') && request.method === 'POST') {
        const convId = path.slice('/api/dm/'.length, -'/keys'.length);
        return uploadDmKeys(env, request, user, convId);
      }
      if (path.startsWith('/api/dm/') && path.endsWith('/messages')) {
        const convId = path.slice('/api/dm/'.length, -'/messages'.length);
        if (request.method === 'GET') return listDmMessages(env, request, user, convId, url);
        if (request.method === 'POST') return postDm(env, request, user, convId);
      }

      if (path.startsWith('/api/messages/') && request.method === 'DELETE') {
        const id = parseInt(path.slice('/api/messages/'.length), 10);
        if (!Number.isInteger(id)) return err('bad id');
        return deleteMessage(env, id, user, false);
      }

      if (path === '/api/reports' && request.method === 'POST') return reportMessage(env, request, user);

      if (path === '/api/media' && request.method === 'POST') return uploadMedia(env, request, user);
      if (path === '/api/media/import' && request.method === 'POST') return importRemoteMedia(env, request, user);
      if (path === '/api/gif/search' && request.method === 'GET') return gifSearch(env, url);

      return err('not found', 404);
    } catch (e) {
      console.error('unhandled error', e);
      return json({ error: 'internal error', detail: String(e && e.message ? e.message : e) }, 500);
    }
  },
};
