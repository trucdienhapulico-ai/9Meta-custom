const assistantPanel = (() => {
  const el = id => document.getElementById('aa-' + id);
  const tabs = document.querySelectorAll('[data-aa-tab]');
  let ctx = { workspaceName: 'Default', profiles: [], activeProfile: null, chatSnapshot: null, contacts: [] };

  function setInfo(text, isErr = false) {
    const node = el('info');
    node.textContent = text || '';
    node.classList.toggle('error', !!isErr);
  }

  function showTab(name) {
    tabs.forEach(t => t.setAttribute('aria-pressed', String(t.dataset.aaTab === name)));
    document.querySelectorAll('[data-aa-page]').forEach(p => { p.hidden = p.dataset.aaPage !== name; });
    setInfo('');
  }
  tabs.forEach(t => { t.onclick = () => showTab(t.dataset.aaTab); });

  async function invoke(action, payload = {}) {
    const res = await ipcRenderer.invoke('assistant-memory', action, payload);
    if (res && res.error) throw new Error(res.error);
    return res;
  }

  async function loadStatus() {
    try {
      const s = await invoke('status');
      const badge = el('badge');
      badge.textContent = s.connected ? 'Đã kết nối' : 'Chưa kết nối';
      badge.className = 'aa-badge ' + (s.connected ? 'ok' : 'warn');
      el('home-input').value = s.assistantHome || '';
      el('runtime-input').value = s.runtimeDir || '';
      el('stat-files').textContent = String(s.memoryFileCount ?? 0);
      el('stat-cli').textContent = s.hasCli ? 'Sẵn sàng (FTS5)' : 'Tìm cục bộ';
      el('stat-core').textContent = [
        s.files?.profile ? 'profile' : null,
        s.files?.tasks ? 'tasks' : null,
        s.files?.coreLessons ? 'core' : null,
      ].filter(Boolean).join(', ') || 'Chưa có';
      el('open-folder').disabled = !s.homeExists;
      el('reindex').disabled = !s.hasCli;
      if (s.connected) await loadFiles();
    } catch (err) {
      setInfo(err.message, true);
    }
  }

  async function loadFiles() {
    try {
      const list = await invoke('list-files');
      const sel = el('file-select');
      sel.replaceChildren(...list.map(it => new Option(it.relPath, it.relPath)));
      if (list.length) await openFile(list[0].relPath, false);
    } catch (err) {
      setInfo(err.message, true);
    }
  }

  async function openFile(relPath, switchView = true) {
    if (!relPath) return;
    try {
      const res = await invoke('read-file', { relPath });
      el('file-meta').textContent = `${res.relPath} · ${res.size} bytes`;
      el('file-content').textContent = res.content;
      el('file-select').value = res.relPath;
      if (switchView) showTab('files');
    } catch (err) {
      setInfo(err.message, true);
    }
  }

  async function runSearch() {
    const q = el('search-input').value.trim();
    if (!q) return setInfo('Nhập từ khóa để tra cứu bộ nhớ.');
    setInfo('Đang tra cứu...');
    try {
      const res = await invoke('search', { query: q, limit: 12 });
      const wrap = el('search-results');
      wrap.replaceChildren();
      if (!res.hits.length) {
        const empty = document.createElement('div');
        empty.className = 'download-meta';
        empty.textContent = `Không tìm thấy kết quả cho "${q}".`;
        wrap.appendChild(empty);
      } else {
        for (const hit of res.hits) {
          const btn = document.createElement('button');
          btn.className = 'aa-hit';
          const title = document.createElement('strong');
          title.textContent = hit.title || hit.relPath;
          const meta = document.createElement('small');
          meta.textContent = `[${hit.category}] ${hit.relPath}`;
          const sn = document.createElement('p');
          sn.textContent = hit.snippet || '';
          btn.append(title, meta, sn);
          btn.onclick = () => openFile(hit.relPath, true);
          wrap.appendChild(btn);
        }
      }
      setInfo(`Tìm thấy ${res.hits.length} kết quả (${res.mode === 'fts5+local' ? 'FTS5 + quét cục bộ' : 'quét cục bộ'}).`);
    } catch (err) {
      setInfo(err.message, true);
    }
  }

  el('save-config').onclick = async () => {
    try {
      await invoke('save-config', {
        assistantHome: el('home-input').value.trim(),
        runtimeDir: el('runtime-input').value.trim(),
      });
      await loadStatus();
      setInfo('Đã lưu đường dẫn kho bộ nhớ AntigravityAssistant.');
    } catch (err) {
      setInfo(err.message, true);
    }
  };
  el('open-folder').onclick = () => invoke('open-folder').catch(e => setInfo(e.message, true));
  el('reindex').onclick = async () => {
    setInfo('Đang cập nhật chỉ mục FTS5...');
    try {
      const res = await invoke('reindex');
      setInfo('Đã cập nhật FTS5: ' + (res.output || 'OK'));
    } catch (err) {
      setInfo(err.message, true);
    }
  };
  el('search-btn').onclick = runSearch;
  el('search-input').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });
  el('file-select').onchange = e => openFile(e.target.value, false);
  el('file-reload').onclick = () => openFile(el('file-select').value, false);

  el('save-task').onclick = async () => {
    const text = el('note-text').value.trim();
    const attach = el('attach-chat').checked;
    setInfo('Đang ghi vào memory/tasks.md...');
    try {
      const res = await invoke('add-task', {
        text,
        profileName: ctx.activeProfile?.name || '',
        platform: ctx.activeProfile?.platform || '',
        chatName: attach ? (ctx.chatSnapshot?.name || '') : '',
      });
      el('note-text').value = '';
      setInfo(`Đã ghi việc ${res.taskId} vào ${res.relPath}.`);
      await loadFiles();
    } catch (err) {
      setInfo(err.message, true);
    }
  };

  el('save-handoff').onclick = async () => {
    const note = el('note-text').value.trim();
    const title = el('handoff-title').value.trim() || ctx.chatSnapshot?.name || 'Bàn giao từ 9Meta Custom';
    setInfo('Đang tạo tệp bàn giao...');
    try {
      const res = await invoke('add-handoff', {
        title,
        note,
        profileName: ctx.activeProfile?.name || '',
        platform: ctx.activeProfile?.platform || '',
        chatName: el('attach-chat').checked ? (ctx.chatSnapshot?.name || '') : '',
      });
      setInfo(`Đã tạo ${res.relPath}.`);
      await loadFiles();
    } catch (err) {
      setInfo(err.message, true);
    }
  };

  el('export-crm').onclick = async () => {
    setInfo('Đang xuất tóm tắt CRM sang memory/handoff/9meta_crm_latest.md...');
    try {
      const res = await invoke('export-crm', {
        workspaceName: ctx.workspaceName,
        profiles: ctx.profiles,
        contacts: ctx.contacts,
      });
      setInfo(`Đã xuất ${res.contactCount} liên hệ CRM → ${res.relPath}.`);
      await loadFiles();
    } catch (err) {
      setInfo(err.message, true);
    }
  };

  return {
    open(nextCtx = {}) {
      ctx = { ...ctx, ...nextCtx };
      const chatText = ctx.chatSnapshot?.name
        ? `${ctx.activeProfile?.name || 'Profile'} · ${ctx.chatSnapshot.name}`
        : (ctx.activeProfile?.name || 'Chưa chọn tab chat');
      el('ctx').textContent = `Workspace: ${ctx.workspaceName} · ${chatText}`;
      showTab('status');
      loadStatus();
    },
  };
})();
