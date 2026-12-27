const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../assistant/store');

function createTempAssistant(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '9meta-aa-test-'));
  const home = path.join(root, 'home');
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(path.join(home, 'memory', 'handoff'), { recursive: true });
  fs.mkdirSync(path.join(home, 'lessons'), { recursive: true });
  fs.mkdirSync(path.join(home, 'archive'), { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });

  fs.writeFileSync(path.join(home, 'memory', 'profile.md'), '# Hồ sơ\nƯa thích trả lời ngắn gọn.\n', 'utf8');
  fs.writeFileSync(path.join(home, 'memory', 'tasks.md'), '# Tasks\n\n## Việc cần chủ nhân quyết / làm\n| ID | Đầu việc | Hạn | Ưu tiên | Trạng thái | Ghi chú |\n|---|---|---|---|---|---|\n| T-001 | Test | — | Cao | Đang chờ | ok |\n\n## Việc đã giao cho người khác\n', 'utf8');
  fs.writeFileSync(path.join(home, 'memory', 'INDEX.md'), '# Index\n', 'utf8');
  fs.writeFileSync(path.join(home, 'lessons', 'core.md'), '# Core\nKiểm tra ngân sách ads trước khi bật.\n', 'utf8');
  // Write runtime config WITH UTF-8 BOM to ensure BOM-safe parsing
  fs.writeFileSync(path.join(runtime, 'config.json'), '\uFEFF' + JSON.stringify({ assistant_home: home }), 'utf8');

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { home, runtime };
}

test('resolves BOM config, reports status, and lists files', t => {
  const { home, runtime } = createTempAssistant(t);
  const status = store.getStatus({ runtimeDir: runtime });
  assert.equal(status.connected, true);
  assert.equal(status.assistantHome, home);
  assert.equal(status.memoryFileCount, 4);
  assert.equal(status.files.profile, true);
  assert.equal(status.files.tasks, true);
  assert.equal(status.files.coreLessons, true);
  const list = store.listMemoryFiles({ runtimeDir: runtime });
  assert.equal(list[0].relPath, 'memory/tasks.md');
});

test('accent-insensitive search, readFile, and path traversal protection', async t => {
  const { home, runtime } = createTempAssistant(t);
  const res = await store.searchMemory({ runtimeDir: runtime }, 'ngan sach ads', 5);
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].relPath, 'lessons/core.md');
  const file = store.readMemoryFile({ runtimeDir: runtime }, 'memory/profile.md');
  assert.match(file.content, /Hồ sơ/);
  assert.throws(() => store.readMemoryFile({ runtimeDir: runtime }, '../runtime/config.json'));
  assert.throws(() => store.readMemoryFile({ runtimeDir: runtime }, 'secrets/.env'));
  assert.equal(store.assertSafeRelativePath(home, 'memory/tasks.md').normalizedRel, 'memory/tasks.md');
});

test('appendQuickTaskNote, saveChatHandoff, and exportCrmSummary write clean Markdown', t => {
  const { home, runtime } = createTempAssistant(t);
  const task = store.appendQuickTaskNote({ runtimeDir: runtime }, {
    text: 'Gửi báo giá tủ điện cho khách',
    profileName: 'Zalo KD',
    platform: 'zalo',
    chatName: 'Anh Minh',
  });
  assert.equal(task.relPath, 'memory/tasks.md');
  const tasksMd = fs.readFileSync(path.join(home, 'memory', 'tasks.md'), 'utf8');
  assert.match(tasksMd, /Gửi báo giá tủ điện cho khách/);
  assert.match(tasksMd, /Anh Minh/);

  const handoff = store.saveChatHandoff({ runtimeDir: runtime }, {
    title: 'Khách hỏi dự án 11 Láng Hạ',
    note: 'Cần xác nhận tiến độ tuần sau.',
    profileName: 'Zalo KD',
    platform: 'zalo',
    chatName: '11 Láng Hạ',
  });
  assert.ok(fs.existsSync(handoff.fullPath));
  assert.match(fs.readFileSync(handoff.fullPath, 'utf8'), /in_progress/);

  const crm = store.exportCrmSummary({ runtimeDir: runtime }, {
    workspaceName: 'Golf',
    profiles: [{ id: 'p1', name: 'KD 1', platform: 'zalo' }],
    contacts: [{ name: 'Chị Lan', profileId: 'p1', status: 'hot', tags: ['VIP'], note: 'Hẹn gọi chiều' }],
  });
  assert.equal(crm.contactCount, 1);
  assert.match(fs.readFileSync(crm.fullPath, 'utf8'), /Chị Lan/);
});
