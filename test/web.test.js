const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWebViewer } = require('../web/server');
const assistantStore = require('../assistant/store');

test('web viewer enforces PIN/token auth, supports CRM CRUD, and connects AntigravityAssistant', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ach-web-test-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'memory', 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(home, 'memory', 'tasks.md'), '# Tasks\n', 'utf8');
  fs.writeFileSync(path.join(home, 'memory', 'profile.md'), '# Hồ sơ\nNội dung kiểm thử.\n', 'utf8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sample = {
    locked: false,
    currentWorkspace: { id: 'default', name: 'Golf Test' },
    workspaces: [{ id: 'default', name: 'Golf Test' }],
    activeProfileId: 'p1',
    assistantOverride: { assistantHome: home, runtimeDir: path.join(root, 'rt') },
    data: {
      profiles: [{ id: 'p1', name: 'Zalo KD', platform: 'zalo', proxy: 'http://user:SECRET@1.2.3.4:8080' }],
      quickReplies: [{ message: 'Xin chào anh/chị!' }],
      crmContacts: [{ id: 'c1', profileId: 'p1', name: 'Anh Minh', phone: '0901234567', status: 'hot', tags: ['VIP'], note: 'Báo giá' }],
      campaigns: [{ id: 'cp1', name: 'Test', mode: 'assist', logs: [{ status: 'assisted' }] }],
      recentChats: ['Nhóm Sân Golf'],
    },
  };

  const viewer = createWebViewer({
    appName: 'Antigravity Chat Hub',
    version: '2.0.0',
    getConfig: () => ({ port: 0, pin: '246810', token: 'super-secret-token-xyz' }),
    getSnapshot: () => sample,
    assistantStore,
    upsertContact: (id, payload) => {
      if (id) {
        const idx = sample.data.crmContacts.findIndex(c => c.id === id);
        sample.data.crmContacts[idx] = { ...sample.data.crmContacts[idx], ...payload };
        return sample.data.crmContacts[idx];
      }
      const created = { id: 'c_new', ...payload };
      sample.data.crmContacts.unshift(created);
      return created;
    },
  });
  const started = await viewer.start(0);
  t.after(() => viewer.stop());
  const base = started.url;

  // Unauthenticated endpoints blocked
  assert.equal((await fetch(`${base}/api/overview`)).status, 401);
  assert.equal((await fetch(`${base}/api/crm`)).status, 401);
  assert.equal((await fetch(`${base}/api/auth/status`)).status, 200);

  // Wrong PIN fails with 401
  assert.equal((await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '000000' }),
  })).status, 401);

  // Valid PIN succeeds and sets HttpOnly cookie
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '246810' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // Overview strips proxy secrets!
  const ovRes = await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } });
  assert.equal(ovRes.status, 200);
  const ovText = await ovRes.text();
  assert.doesNotMatch(ovText, /SECRET/);
  const ov = JSON.parse(ovText);
  assert.equal(ov.stats.profiles, 1);
  assert.equal(ov.profiles[0].hasProxy, true);

  // Bearer token also works
  assert.equal((await fetch(`${base}/api/quick-replies`, {
    headers: { Authorization: 'Bearer super-secret-token-xyz' },
  })).status, 200);

  // CRM create & edit
  const addRes = await fetch(`${base}/api/crm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'Chị Lan', phone: '0987654321', status: 'new', tags: ['Golf'], note: 'Hỏi lịch' }),
  });
  assert.equal(addRes.status, 201);
  const editRes = await fetch(`${base}/api/crm/c_new`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'Chị Lan', status: 'hot', note: 'Đã hẹn sáng mai' }),
  });
  assert.equal(editRes.status, 200);
  const crmList = await (await fetch(`${base}/api/crm?q=chi lan`, { headers: { Cookie: cookie } })).json();
  assert.equal(crmList.items[0].status, 'hot');

  // Assistant quick task & search & export CRM
  const taskRes = await fetch(`${base}/api/assistant/task`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ text: 'Gọi lại chị Lan xác nhận lịch' }),
  });
  assert.equal(taskRes.status, 201);
  const searchRes = await (await fetch(`${base}/api/assistant/search?q=chi lan`, { headers: { Cookie: cookie } })).json();
  assert.equal(searchRes.hits.length, 1);

  const exportRes = await fetch(`${base}/api/assistant/export-crm`, {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  assert.equal(exportRes.status, 200);
  assert.ok(fs.existsSync(path.join(home, 'memory', 'handoff', '9meta_crm_latest.md')));

  // App locked blocks authenticated API with 423
  sample.locked = true;
  assert.equal((await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } })).status, 423);
  sample.locked = false;

  // resetSessions invalidates cookie immediately
  viewer.resetSessions();
  assert.equal((await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } })).status, 401);
});
