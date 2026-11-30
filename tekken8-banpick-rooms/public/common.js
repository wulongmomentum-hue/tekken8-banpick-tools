// 공용 유틸
window.U = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function toast(msg, ok) {
    let t = document.getElementById('bp-toast');
    if (!t) { t = document.createElement('div'); t.id = 'bp-toast'; document.body.appendChild(t); }
    t.textContent = msg; t.style.background = ok ? '#2e8b57' : '#e8243c'; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2200);
  }
  function portrait(c) {
    const ini = c.name.split(/[\s-]+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
    return `<div class="portrait"><span class="initials">${ini}</span><img src="/char/${c.id}" alt="" loading="lazy" onerror="this.remove()"></div>`;
  }
  // 롱폴링 루프: 터널/프록시를 거쳐도 동작
  async function poll(urlFn, { onData, onFatal, onConn }) {
    let fails = 0;
    for (;;) {
      try {
        const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 35000);
        const r = await fetch(urlFn(), { cache: 'no-store', signal: ctrl.signal, headers: { 'x-bp': '1' } });
        clearTimeout(to);
        if (r.status === 403) { const j = await r.json().catch(() => ({})); onFatal && onFatal(j.error); return; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        fails = 0; onConn && onConn(true);
        onData(await r.json());
      } catch (e) {
        fails++; if (fails >= 2) onConn && onConn(false);
        await new Promise(r => setTimeout(r, Math.min(5000, 1000 * fails)));
      }
    }
  }
  async function post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bp': '1' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({ ok: false, error: '서버 응답 오류' }));
    if (!j.ok) { toast(j.error || '실패'); throw new Error(j.error); }
    return j;
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); }
    catch { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); }
    toast('복사했습니다', true);
  }
  return { esc, toast, portrait, poll, post, copy };
})();
