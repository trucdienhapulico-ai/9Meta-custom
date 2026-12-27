const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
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

function slugify(text, maxLen = 40) {
  const s = stripViAccents(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (s.slice(0, maxLen).replace(/-+$/g, '')) || 'note';
}

function formatLocalNow(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  return { date: `${y}-${m}-${d}`, time: `${hh}:${mm}`, stamp: `${y}-${m}-${d} ${hh}:${mm}`, fileStamp: `${y}-${m}-${d}_${hh}${mm}` };
}

function resolveAssistantPaths(override = {}) {
  const defaultRuntime = path.join(os.homedir(), '.assistant-runtime');
  const runtimeDir = String(override.runtimeDir || process.env.ASSISTANT_RUNTIME_DIR || defaultRuntime).trim();
  const runtimeCfg = readJsonSafe(path.join(runtimeDir, 'config.json')) || {};
  const assistantHome = String(
    override.assistantHome || process.env.ASSISTANT_HOME || runtimeCfg.assistant_home || ''
  ).trim();

  const cliScript = path.join(runtimeDir, 'assistant_cli.py');
  const venvPython = path.join(runtimeDir, '.venv', 'Scripts', 'python.exe');
  const fallbackPython = path.join(runtimeDir, '.venv', 'bin', 'python');
  const pythonExe = fs.existsSync(venvPython) ? venvPython : (fs.existsSync(fallbackPython) ? fallbackPython : '');

  return {
    runtimeDir,
    assistantHome,
    cliScript,
    pythonExe,
    hasCli: Boolean(cliScript && pythonExe && fs.existsSync(cliScript)),
  };
}

function assertSafeRelativePath(assistantHome, relPath) {
  if (!assistantHome) throw new Error('Chưa cấu hình đường dẫn AssistantHome.');
  if (!relPath || typeof relPath !== 'string') throw new Error('Đường dẫn tệp không hợp lệ.');
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = normalizedRel.toLowerCase();
  if (lower.includes('..') || lower.includes('.env') || lower.startsWith('secrets/')) {
    throw new Error('Không được phép truy cập tệp ngoài kho bộ nhớ hoặc tệp bí mật.');
  }
  const base = path.resolve(assistantHome);
  const resolved = path.resolve(base, normalizedRel);
  const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
  if (resolved !== base && !resolved.startsWith(baseWithSep)) {
    throw new Error('Đường dẫn vượt ra ngoài kho bộ nhớ.');
  }
  return { resolved, normalizedRel };
}

function walkMarkdownFiles(rootDir, subdir, maxFiles = 150) {
  const start = path.join(rootDir, subdir);
  if (!fs.existsSync(start)) return [];
  const results = [];
  const stack = [start];
  while (stack.length && results.length < maxFiles) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (!ent.name.startsWith('.')) stack.push(full);
      } else if (ent.isFile() && /\.(md|txt)$/i.test(ent.name)) {
        results.push(full);
      }
    }
  }
  return results;
}

function getStatus(override = {}) {
  const paths = resolveAssistantPaths(override);
  const home = paths.assistantHome;
  const homeExists = Boolean(home && fs.existsSync(home));
  const checkRel = rel => Boolean(homeExists && fs.existsSync(path.join(home, rel)));

  const files = {
    profile: checkRel('memory/profile.md'),
    tasks: checkRel('memory/tasks.md'),
    index: checkRel('memory/INDEX.md'),
    coreLessons: checkRel('lessons/core.md'),
    handoffDir: checkRel('memory/handoff'),
    archiveDir: checkRel('archive'),
  };

  let memoryFileCount = 0;
  if (homeExists) {
    for (const sub of ['memory', 'lessons', 'archive']) {
      memoryFileCount += walkMarkdownFiles(home, sub, 500).length;
    }
  }

  return {
    connected: Boolean(homeExists && (files.profile || files.tasks || files.index)),
    assistantHome: home,
    runtimeDir: paths.runtimeDir,
    runtimeExists: fs.existsSync(paths.runtimeDir),
    hasCli: paths.hasCli,
    homeExists,
    memoryFileCount,
    files,
  };
}

function listMemoryFiles(override = {}) {
  const paths = resolveAssistantPaths(override);
  if (!paths.assistantHome || !fs.existsSync(paths.assistantHome)) return [];
  const items = [];
  for (const sub of ['memory', 'lessons']) {
    for (const full of walkMarkdownFiles(paths.assistantHome, sub, 200)) {
      const rel = path.relative(paths.assistantHome, full).replace(/\\/g, '/');
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch {}
      items.push({ relPath: rel, category: sub, mtime });
    }
  }
  const priority = ['memory/tasks.md', 'memory/profile.md', 'memory/INDEX.md', 'lessons/core.md'];
  items.sort((a, b) => {
    const pa = priority.indexOf(a.relPath);
    const pb = priority.indexOf(b.relPath);
    if (pa !== -1 || pb !== -1) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
    return b.mtime - a.mtime;
  });
  return items;
}

function readMemoryFile(override = {}, relPath) {
  const paths = resolveAssistantPaths(override);
  const { resolved, normalizedRel } = assertSafeRelativePath(paths.assistantHome, relPath);
  if (!fs.existsSync(resolved)) throw new Error(`Không tìm thấy tệp: ${normalizedRel}`);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error('Mục được chọn không phải là tệp.');
  const raw = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '');
  const truncated = raw.length > 60000;
  return {
    relPath: normalizedRel,
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
    truncated,
    content: truncated ? raw.slice(0, 60000) + '\n\n...[đã cắt bớt để hiển thị nhanh]...' : raw,
  };
}

function searchMemoryFallback(assistantHome, query, limit = 10) {
  const needle = stripViAccents(query);
  if (!needle || !assistantHome || !fs.existsSync(assistantHome)) return [];
  const terms = needle.split(' ').filter(Boolean);
  const hits = [];

  for (const sub of ['memory', 'lessons', 'archive']) {
    const files = walkMarkdownFiles(assistantHome, sub, 300);
    for (const full of files) {
      let text;
      try {
        text = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
      } catch {
        continue;
      }
      const normText = stripViAccents(text);
      if (!terms.every(t => normText.includes(t))) continue;

      const lines = text.split(/\r?\n/);
      const titleLine = lines.find(l => l.trim().startsWith('#')) || path.basename(full);
      let snippet = '';
      let score = 0;
      for (const line of lines) {
        const nl = stripViAccents(line);
        const lineMatches = terms.filter(t => nl.includes(t)).length;
        if (lineMatches > score) {
          score = lineMatches;
          snippet = line.trim();
        }
      }
      const relPath = path.relative(assistantHome, full).replace(/\\/g, '/');
      hits.push({
        category: sub,
        relPath,
        title: titleLine.replace(/^#+\s*/, '').trim(),
        snippet: (snippet || lines.slice(0, 3).join(' ')).slice(0, 220),
        score,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  return hits.slice(0, Math.min(25, Math.max(1, Number(limit) || 10)));
}

function runAssistantCli(paths, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(paths.pythonExe, [paths.cliScript, ...args], {
      cwd: paths.runtimeDir,
      timeout: timeoutMs,
      windowsHide: true,
      env: {
        ...process.env,
        ASSISTANT_HOME: paths.assistantHome,
        ASSISTANT_RUNTIME_DIR: paths.runtimeDir,
        PYTHONIOENCODING: 'utf-8',
      },
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message || '').trim() || 'CLI error'));
      resolve(String(stdout || '').trim());
    });
  });
}

async function searchMemory(override = {}, query, limit = 10) {
  const q = String(query || '').trim();
  if (!q) return { mode: 'none', query: '', hits: [] };
  const paths = resolveAssistantPaths(override);
  if (!paths.assistantHome || !fs.existsSync(paths.assistantHome)) {
    throw new Error('Chưa kết nối kho bộ nhớ AntigravityAssistant.');
  }

  // Always return structured cards using JS accent-insensitive scan, enriched with FTS5 output status
  const hits = searchMemoryFallback(paths.assistantHome, q, limit);
  if (paths.hasCli) {
    try {
      const cliOut = await runAssistantCli(paths, ['search', q], 8000);
      return { mode: 'fts5+local', query: q, cliPreview: cliOut, hits };
    } catch {
      return { mode: 'local', query: q, hits };
    }
  }
  return { mode: 'local', query: q, hits };
}

function appendQuickTaskNote(override = {}, { text, profileName = '', platform = '', chatName = '' } = {}) {
  const paths = resolveAssistantPaths(override);
  const body = String(text || '').trim();
  if (!body) throw new Error('Nhập nội dung ghi chú trước khi lưu.');
  const { resolved } = assertSafeRelativePath(paths.assistantHome, 'memory/tasks.md');
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const now = formatLocalNow();
  const srcParts = [platform, profileName, chatName ? `chat: ${chatName}` : ''].filter(Boolean);
  const srcLabel = srcParts.length ? srcParts.join(' · ') : '9Meta Custom';
  const safeBody = body.replace(/\|/g, '/').replace(/\r?\n/g, ' ');
  const taskId = `NM-${now.date.replace(/-/g, '').slice(2)}${now.time.replace(':', '')}`;
  const row = `| ${taskId} | ${safeBody} | — | Thường | Chờ xử lý | Nguồn 9Meta Custom (${srcLabel}) lúc ${now.stamp} |`;

  if (!fs.existsSync(resolved)) {
    const header = [
      '# Danh sách Công việc & Theo dõi Giao việc (Active Tasks)',
      '',
      '## Ghi chú nhanh từ 9Meta Custom',
      '| ID | Đầu việc | Hạn | Ưu tiên | Trạng thái | Ghi chú |',
      '|---|---|---|---|---|---|',
      row,
      '',
    ].join('\n');
    fs.writeFileSync(resolved, header, 'utf8');
  } else {
    const existing = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '');
    const sectionHeader = '## Ghi chú nhanh từ 9Meta Custom';
    let updated;
    if (existing.includes(sectionHeader)) {
      updated = existing.trimEnd() + '\n' + row + '\n';
    } else if (existing.includes('## Việc cần chủ nhân quyết')) {
      const lines = existing.split(/\r?\n/);
      let insertAt = lines.findIndex(l => l.startsWith('## Việc đã giao'));
      if (insertAt === -1) insertAt = lines.length;
      while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
      lines.splice(insertAt, 0, row);
      updated = lines.join('\n').trimEnd() + '\n';
    } else {
      updated = existing.trimEnd() + `\n\n${sectionHeader}\n| ID | Đầu việc | Hạn | Ưu tiên | Trạng thái | Ghi chú |\n|---|---|---|---|---|---|\n${row}\n`;
    }
    fs.writeFileSync(resolved, updated, 'utf8');
  }

  return { relPath: 'memory/tasks.md', taskId, row };
}

function saveChatHandoff(override = {}, { title, note, profileName = '', platform = '', chatName = '' } = {}) {
  const paths = resolveAssistantPaths(override);
  const cleanNote = String(note || '').trim();
  const cleanTitle = String(title || chatName || 'Ghi chú từ 9Meta Custom').trim();
  if (!cleanNote && !chatName) throw new Error('Nhập nội dung bàn giao hoặc mở 1 tab chat trước.');
  const now = formatLocalNow();
  const relPath = `memory/handoff/${now.fileStamp}_9meta-${slugify(cleanTitle)}.md`;
  const { resolved } = assertSafeRelativePath(paths.assistantHome, relPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const content = [
    `# Bàn giao từ 9Meta Custom: ${cleanTitle}`,
    '',
    `- **Tạo lúc**: \`${now.stamp}\``,
    `- **Trạng thái**: \`in_progress\``,
    `- **Nguồn**: \`${[platform, profileName].filter(Boolean).join(' / ') || '9Meta Custom'}\``,
    chatName ? `- **Hội thoại đang mở**: ${chatName}` : null,
    '',
    '## Nội dung / Yêu cầu tiếp theo',
    cleanNote || '- Xem lại hội thoại đang mở và xử lý tiếp.',
    '',
  ].filter(v => v !== null).join('\n');

  fs.writeFileSync(resolved, content, 'utf8');
  return { relPath, fullPath: resolved };
}

function exportCrmSummary(override = {}, { workspaceName = 'Default', profiles = [], contacts = [] } = {}) {
  const paths = resolveAssistantPaths(override);
  const relPath = 'memory/handoff/9meta_crm_latest.md';
  const { resolved } = assertSafeRelativePath(paths.assistantHome, relPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const now = formatLocalNow();
  const profileMap = new Map(profiles.map(p => [String(p.id), `${p.name || p.id} (${p.platform || 'chat'})`]));

  const counts = {};
  for (const c of contacts) {
    const st = String(c.status || 'new');
    counts[st] = (counts[st] || 0) + 1;
  }

  const lines = [
    `# Tổng hợp CRM từ 9Meta Custom (${workspaceName})`,
    '',
    `- **Cập nhật lúc**: \`${now.stamp}\``,
    `- **Số profile**: ${profiles.length}`,
    `- **Số liên hệ CRM**: ${contacts.length}`,
    `- **Theo trạng thái**: ${Object.entries(counts).map(([k, v]) => `\`${k}\`: ${v}`).join(' · ') || 'Chưa có'}`,
    '',
    '| Tên khách hàng | Profile | Trạng thái | Tags | Ghi chú |',
    '|---|---|---|---|---|',
  ];
  for (const c of contacts.slice(0, 200)) {
    const esc = v => String(v || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
    const tags = Array.isArray(c.tags) ? c.tags.join(', ') : esc(c.tags);
    lines.push(`| ${esc(c.name)} | ${esc(profileMap.get(String(c.profileId)) || c.profileId)} | ${esc(c.status || 'new')} | ${esc(tags)} | ${esc(c.note).slice(0, 100)} |`);
  }
  if (!contacts.length) {
    lines.push('| *(Chưa có liên hệ CRM trong workspace này)* | — | — | — | — |');
  }
  fs.writeFileSync(resolved, lines.join('\n') + '\n', 'utf8');
  return { relPath, fullPath: resolved, contactCount: contacts.length };
}

async function reindexFts(override = {}) {
  const paths = resolveAssistantPaths(override);
  if (!paths.hasCli) throw new Error('Chưa tìm thấy assistant_cli.py hoặc virtualenv Python trong runtimeDir.');
  const output = await runAssistantCli(paths, ['reindex'], 25000);
  return { output };
}

module.exports = {
  resolveAssistantPaths,
  assertSafeRelativePath,
  getStatus,
  listMemoryFiles,
  readMemoryFile,
  searchMemory,
  appendQuickTaskNote,
  saveChatHandoff,
  exportCrmSummary,
  reindexFts,
};
