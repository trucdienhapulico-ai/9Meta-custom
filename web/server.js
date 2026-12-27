const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const SESSION_COOKIE = 'ach_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_FAILS = 6;

function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function generatePin() {
  return String(crypto.randomInt(100000, 1000000));
}

function safeEqual(a, b) {
  const sa = Buffer.from(String(a || ''), 'utf8');
  const sb = Buffer.from(String(b || ''), 'utf8');
  if (sa.length === 0 || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(sa, sb);
}

function stripViAccents(text) {
  return String(text || '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('Dữ liệu gửi lên quá lớn.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON không hợp lệ.'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeProfile(p, activeProfileId) {
  return {
    id: String(p.id || ''),
    name: String(p.name || 'Profile'),
    platform: String(p.platform || 'zalo'),
    avatar: (typeof p.avatar === 'string' && (p.avatar.startsWith('http') || p.avatar.startsWith('data:'))) ? p.avatar : '',
    hasProxy: Boolean(p.proxy && String(p.proxy).trim()),
    isActive: String(p.id || '') === String(activeProfileId || ''),
  };
}

function sanitizeCampaign(c) {
  const logs = Array.isArray(c.logs) ? c.logs : [];
  const accLogs = Array.isArray(c.accountLogs) ? c.accountLogs : [];
  const allLogs = logs.concat(accLogs);
  const sent = allLogs.filter(x => x && x.status === 'sent').length;
  const failed = allLogs.filter(x => x && x.status === 'failed').length;
  const assisted = allLogs.filter(x => x && x.status === 'assisted').length;
  return {
    id: String(c.id || ''),
    name: String(c.name || 'Chiến dịch'),
    mode: String(c.mode || 'assist'),
    status: String(c.status || 'draft'),
    profileId: c.profileId ? String(c.profileId) : '',
    createdAt: c.createdAt || null,
    targetCount: Array.isArray(c.targets) ? c.targets.length : (Array.isArray(c.profileIds) ? c.profileIds.length : 0),
    sent,
    failed,
    assisted,
  };
}

function sanitizeContact(c) {
  const tags = Array.isArray(c.tags)
    ? c.tags.map(t => String(t || '').trim()).filter(Boolean)
    : String(c.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  return {
    id: String(c.id || ''),
    profileId: String(c.profileId || ''),
    name: String(c.name || '').trim(),
    phone: String(c.phone || '').trim(),
    status: String(c.status || 'new').trim() || 'new',
    tags,
    note: String(c.note || '').trim(),
    updatedAt: c.updatedAt || c.createdAt || null,
  };
}

function createWebViewer({
  appName = 'Antigravity Chat Hub',
  version = '2.0.0',
  uiPath = path.join(__dirname, 'ui.html'),
  getConfig,
  getSnapshot,
  upsertContact,
  assistantStore,
  getZcaViewerUrl = () => 'https://windows11pro.tail030e1.ts.net:8788/',
}) {
  let server = null;
  let runningPort = null;
  let startedAt = null;
  const sessions = new Map(); // sessionId -> expiresAt
  const failedAttempts = new Map(); // ip -> number[]

  function pruneSessions() {
    const now = Date.now();
    for (const [sid, exp] of sessions.entries()) {
      if (exp <= now) sessions.delete(sid);
    }
  }

  function isRateLimited(ip) {
    const now = Date.now();
    const list = (failedAttempts.get(ip) || []).filter(ts => now - ts < RATE_WINDOW_MS);
    failedAttempts.set(ip, list);
    return list.length >= RATE_MAX_FAILS;
  }

  function recordFailure(ip) {
    const now = Date.now();
    const list = (failedAttempts.get(ip) || []).filter(ts => now - ts < RATE_WINDOW_MS);
    list.push(now);
    failedAttempts.set(ip, list);
  }

  function getAuthState(req) {
    pruneSessions();
    const cfg = getConfig() || {};
    const token = String(cfg.token || '');
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.startsWith('Bearer ') && token) {
      const provided = authHeader.slice(7).trim();
      if (safeEqual(provided, token)) return { authenticated: true, via: 'bearer' };
    }
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid && sessions.has(sid)) {
      return { authenticated: true, via: 'cookie', sessionId: sid };
    }
    return { authenticated: false };
  }

  function resetSessions() {
    sessions.clear();
  }

  function requireUnlockedSnapshot() {
    const snap = getSnapshot();
    if (!snap || snap.locked) {
      const err = new Error('Ứng dụng desktop đang khóa. Hãy mở khóa trên máy tính trước.');
      err.statusCode = 423;
      throw err;
    }
    return snap;
  }

  async function handleRequest(req, res) {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsed.pathname;
    const method = String(req.method || 'GET').toUpperCase();
    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local').split(',')[0].trim();

    if (method === 'GET' && pathname === '/manifest.json') {
      return sendJson(res, 200, {
        name: appName,
        short_name: 'Chat Hub',
        start_url: '/',
        display: 'standalone',
        background_color: '#0f172a',
        theme_color: '#0068ff',
      });
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      if (!fs.existsSync(uiPath)) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Missing web UI file.');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
      });
      return res.end(fs.readFileSync(uiPath, 'utf8'));
    }

    if (method === 'GET' && pathname === '/api/auth/status') {
      const auth = getAuthState(req);
      const cfg = getConfig() || {};
      return sendJson(res, 200, {
        ok: true,
        appName,
        version,
        authenticated: auth.authenticated,
        requiresPin: Boolean(cfg.pin),
        zcaViewerUrl: getZcaViewerUrl(),
      });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (isRateLimited(clientIp)) {
        return sendJson(res, 429, { ok: false, error: 'Sai quá nhiều lần. Vui lòng chờ 60 giây rồi thử lại.' });
      }
      const body = await readJsonBody(req);
      const cfg = getConfig() || {};
      const pinInput = String(body.pin || body.code || '').trim();
      const tokenInput = String(body.token || '').trim();
      const pinOk = Boolean(cfg.pin && pinInput && safeEqual(pinInput, cfg.pin));
      const tokenOk = Boolean(cfg.token && (tokenInput || pinInput) && safeEqual(tokenInput || pinInput, cfg.token));

      if (!pinOk && !tokenOk) {
        recordFailure(clientIp);
        return sendJson(res, 401, { ok: false, error: 'PIN hoặc mã truy cập không đúng.' });
      }
      failedAttempts.delete(clientIp);
      const sid = crypto.randomBytes(24).toString('base64url');
      sessions.set(sid, Date.now() + SESSION_TTL_MS);
      const secureFlag = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return sendJson(res, 200, { ok: true, authenticated: true }, {
        'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(sid)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureFlag}`,
      });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const auth = getAuthState(req);
      if (auth.sessionId) sessions.delete(auth.sessionId);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
      });
    }

    // All endpoints below require authentication
    const auth = getAuthState(req);
    if (!auth.authenticated) {
      return sendJson(res, 401, { ok: false, error: 'Chưa đăng nhập. Hãy nhập mã PIN hoặc Bearer token.' });
    }

    if (method === 'GET' && pathname === '/api/overview') {
      const snap = requireUnlockedSnapshot();
      const data = snap.data || {};
      const profiles = (data.profiles || []).map(p => sanitizeProfile(p, snap.activeProfileId));
      const contacts = (data.crmContacts || []).map(sanitizeContact);
      const statusCounts = {};
      for (const c of contacts) statusCounts[c.status] = (statusCounts[c.status] || 0) + 1;
      const assistantStatus = assistantStore ? assistantStore.getStatus(snap.assistantOverride || {}) : { connected: false };
      return sendJson(res, 200, {
        ok: true,
        appName,
        version,
        currentWorkspace: snap.currentWorkspace,
        workspaces: (snap.workspaces || []).map(w => ({ id: w.id, name: w.name })),
        activeProfileId: snap.activeProfileId || '',
        profiles,
        stats: {
          profiles: profiles.length,
          contacts: contacts.length,
          quickReplies: (data.quickReplies || []).length,
          campaigns: (data.campaigns || []).length,
          statusCounts,
        },
        recentChats: Array.isArray(data.recentChats) ? data.recentChats.slice(0, 30) : [],
        assistant: assistantStatus,
        zcaViewerUrl: getZcaViewerUrl(),
      });
    }

    if (method === 'GET' && pathname === '/api/crm') {
      const snap = requireUnlockedSnapshot();
      const data = snap.data || {};
      const q = stripViAccents(parsed.searchParams.get('q') || '');
      const statusFilter = String(parsed.searchParams.get('status') || '').trim().toLowerCase();
      const profileId = String(parsed.searchParams.get('profileId') || '').trim();
      const profileMap = new Map((data.profiles || []).map(p => [String(p.id), p.name || String(p.id)]));

      let items = (data.crmContacts || []).map(c => {
        const sc = sanitizeContact(c);
        return { ...sc, profileName: profileMap.get(sc.profileId) || sc.profileId || 'Chưa gắn' };
      });
      if (statusFilter && statusFilter !== 'all') {
        items = items.filter(c => c.status.toLowerCase() === statusFilter);
      }
      if (profileId) {
        items = items.filter(c => c.profileId === profileId);
      }
      if (q) {
        items = items.filter(c => stripViAccents(`${c.name} ${c.phone} ${c.status} ${c.tags.join(' ')} ${c.note} ${c.profileName}`).includes(q));
      }
      return sendJson(res, 200, { ok: true, total: items.length, items });
    }

    if (method === 'POST' && pathname === '/api/crm') {
      requireUnlockedSnapshot();
      const body = await readJsonBody(req);
      if (!String(body.name || '').trim()) {
        return sendJson(res, 400, { ok: false, error: 'Tên khách hàng không được để trống.' });
      }
      const saved = upsertContact(null, body);
      return sendJson(res, 201, { ok: true, contact: sanitizeContact(saved) });
    }

    const crmEditMatch = pathname.match(/^\/api\/crm\/([^/]+)$/);
    if (method === 'PUT' && crmEditMatch) {
      requireUnlockedSnapshot();
      const id = decodeURIComponent(crmEditMatch[1]);
      const body = await readJsonBody(req);
      if (!String(body.name || '').trim()) {
        return sendJson(res, 400, { ok: false, error: 'Tên khách hàng không được để trống.' });
      }
      const saved = upsertContact(id, body);
      return sendJson(res, 200, { ok: true, contact: sanitizeContact(saved) });
    }

    if (method === 'GET' && pathname === '/api/quick-replies') {
      const snap = requireUnlockedSnapshot();
      const items = (snap.data?.quickReplies || []).map((r, i) => ({
        shortcut: `/${i + 1}`,
        message: String(r?.message || ''),
      }));
      return sendJson(res, 200, { ok: true, items });
    }

    if (method === 'GET' && pathname === '/api/campaigns') {
      const snap = requireUnlockedSnapshot();
      const items = (snap.data?.campaigns || []).map(sanitizeCampaign);
      return sendJson(res, 200, { ok: true, items });
    }

    // AntigravityAssistant Memory endpoints
    if (method === 'GET' && pathname === '/api/assistant/status') {
      const snap = requireUnlockedSnapshot();
      return sendJson(res, 200, { ok: true, ...assistantStore.getStatus(snap.assistantOverride || {}) });
    }
    if (method === 'GET' && pathname === '/api/assistant/files') {
      const snap = requireUnlockedSnapshot();
      return sendJson(res, 200, { ok: true, files: assistantStore.listMemoryFiles(snap.assistantOverride || {}) });
    }
    if (method === 'GET' && pathname === '/api/assistant/file') {
      const snap = requireUnlockedSnapshot();
      const rel = parsed.searchParams.get('path') || '';
      const file = assistantStore.readMemoryFile(snap.assistantOverride || {}, rel);
      return sendJson(res, 200, { ok: true, ...file });
    }
    if (method === 'GET' && pathname === '/api/assistant/search') {
      const snap = requireUnlockedSnapshot();
      const q = parsed.searchParams.get('q') || '';
      const resData = await assistantStore.searchMemory(snap.assistantOverride || {}, q, 12);
      return sendJson(res, 200, { ok: true, ...resData });
    }
    if (method === 'POST' && pathname === '/api/assistant/task') {
      const snap = requireUnlockedSnapshot();
      const body = await readJsonBody(req);
      const saved = assistantStore.appendQuickTaskNote(snap.assistantOverride || {}, {
        text: body.text,
        profileName: body.profileName || 'Web Viewer',
        platform: body.platform || 'tailscale',
        chatName: body.chatName || '',
      });
      return sendJson(res, 201, { ok: true, ...saved });
    }
    if (method === 'POST' && pathname === '/api/assistant/handoff') {
      const snap = requireUnlockedSnapshot();
      const body = await readJsonBody(req);
      const saved = assistantStore.saveChatHandoff(snap.assistantOverride || {}, {
        title: body.title,
        note: body.note,
        profileName: body.profileName || 'Web Viewer',
        platform: body.platform || 'tailscale',
        chatName: body.chatName || '',
      });
      return sendJson(res, 201, { ok: true, ...saved });
    }
    if (method === 'POST' && pathname === '/api/assistant/export-crm') {
      const snap = requireUnlockedSnapshot();
      const data = snap.data || {};
      const saved = assistantStore.exportCrmSummary(snap.assistantOverride || {}, {
        workspaceName: snap.currentWorkspace?.name || 'Default',
        profiles: data.profiles || [],
        contacts: data.crmContacts || [],
      });
      return sendJson(res, 200, { ok: true, ...saved });
    }

    return sendJson(res, 404, { ok: false, error: `Không tìm thấy API: ${method} ${pathname}` });
  }

  function start(portOverride) {
    const cfg = getConfig() || {};
    const port = Number(portOverride || cfg.port || 8789);
    if (server && runningPort === port) {
      return Promise.resolve({ running: true, port: runningPort, url: `http://127.0.0.1:${runningPort}` });
    }
    return new Promise((resolve, reject) => {
      stop().then(() => {
        const srv = http.createServer((req, res) => {
          handleRequest(req, res).catch(err => {
            const code = err?.statusCode || 500;
            sendJson(res, code, { ok: false, error: err?.message || String(err) });
          });
        });
        srv.on('error', err => reject(err));
        srv.listen(port, '127.0.0.1', () => {
          server = srv;
          runningPort = srv.address().port;
          startedAt = Date.now();
          resolve({ running: true, port: runningPort, url: `http://127.0.0.1:${runningPort}` });
        });
      }).catch(reject);
    });
  }

  function stop() {
    resetSessions();
    if (!server) return Promise.resolve();
    const toClose = server;
    server = null;
    runningPort = null;
    startedAt = null;
    return new Promise(resolve => {
      toClose.close(() => resolve());
      if (toClose.closeAllConnections) toClose.closeAllConnections();
    });
  }

  function status() {
    return {
      running: Boolean(server),
      port: runningPort,
      localUrl: runningPort ? `http://127.0.0.1:${runningPort}` : null,
      startedAt,
      activeSessions: sessions.size,
    };
  }

  return { start, stop, status, resetSessions, generatePin, generateToken };
}

module.exports = { createWebViewer, generatePin, generateToken };
