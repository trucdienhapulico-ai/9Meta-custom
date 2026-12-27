const webViewerPanel = (() => {
  const el = id => document.getElementById('wv-' + id);

  function setInfo(msg, isErr = false) {
    const node = el('info');
    node.textContent = msg || '';
    node.style.color = isErr ? '#f87171' : '';
  }

  function render(st) {
    const running = !!st.running;
    const badge = el('badge');
    badge.textContent = running ? `Đang chạy (cổng ${st.port})` : 'Đang tắt';
    badge.className = 'wv-badge ' + (running ? 'ok' : 'warn');
    el('local-url').textContent = st.localUrl || `http://127.0.0.1:${st.port || 8789}`;
    el('tailscale-url').textContent = st.tailscaleUrl || `https://windows11pro.tail030e1.ts.net:${st.port || 8789}/`;
    el('pin').textContent = st.pin || '—';
    el('token').textContent = st.token || '—';
    el('sessions').textContent = String(st.activeSessions || 0);
    el('port-input').value = st.port || 8789;
    el('toggle').textContent = running ? 'Tắt Web Viewer' : 'Bật Web Viewer';
    el('toggle').dataset.running = running ? '1' : '0';
  }

  async function call(action, payload = {}) {
    const res = await ipcRenderer.invoke('web-viewer', action, payload);
    if (res && res.error) throw new Error(res.error);
    return res;
  }

  async function refresh() {
    try { render(await call('status')); } catch (e) { setInfo(e.message, true); }
  }

  el('toggle').onclick = async () => {
    const isRunning = el('toggle').dataset.running === '1';
    try {
      const st = await call(isRunning ? 'stop' : 'start', { port: Number(el('port-input').value || 8789) });
      render(st);
      setInfo(isRunning ? 'Đã tắt Web Viewer.' : `Đã bật Web Viewer tại ${st.localUrl}`);
    } catch (e) { setInfo(e.message, true); }
  };
  el('rotate').onclick = async () => {
    try {
      const st = await call('rotate-auth');
      render(st);
      setInfo('Đã tạo PIN & Bearer Token mới (mọi phiên cũ đã đăng xuất).');
    } catch (e) { setInfo(e.message, true); }
  };
  el('copy-link').onclick = () => { clipboard.writeText(el('tailscale-url').textContent); setInfo('Đã sao chép link Tailscale.'); };
  el('copy-pin').onclick = () => { clipboard.writeText(el('pin').textContent); setInfo('Đã sao chép mã PIN.'); };
  el('copy-token').onclick = () => { clipboard.writeText(el('token').textContent); setInfo('Đã sao chép Access Token.'); };
  el('open-local').onclick = () => shell.openExternal(el('local-url').textContent);

  return { open() { setInfo(''); refresh(); } };
})();
