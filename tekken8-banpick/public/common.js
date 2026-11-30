// 공용 클라이언트 유틸
window.BP = (() => {
  const listeners = [];
  let state = null, offset = 0;

  function connect(query = '') {
    const es = new EventSource('/events' + query);
    es.onmessage = e => {
      state = JSON.parse(e.data);
      offset = state.serverNow - Date.now();
      listeners.forEach(fn => fn(state));
    };
    es.onerror = () => { document.body.classList.add('disconnected'); };
    es.onopen = () => { document.body.classList.remove('disconnected'); };
  }

  function apply(s) {
    state = s;
    offset = state.serverNow - Date.now();
    listeners.forEach(fn => { try { fn(state); } catch (e) { console.error(e); } });
  }

  // 롱폴링 연결: 터널/프록시를 거쳐도 동작 (선수 페이지용)
  //  onFatal: 링크가 무효(403)일 때 호출
  async function connectPoll(query = '', { initial = null, onFatal } = {}) {
    if (initial) apply(initial);
    let fails = 0;
    for (;;) {
      try {
        const rev = state ? state.rev : -1;
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 35000);
        const r = await fetch(`/api/poll${query}${query ? '&' : '?'}rev=${rev}&t=${Date.now()}`, { cache: 'no-store', signal: ctrl.signal });
        clearTimeout(to);
        if (r.status === 403) { onFatal && onFatal(); return; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const s = await r.json();
        fails = 0;
        document.body.classList.remove('disconnected');
        if (!state || s.rev !== state.rev) apply(s); else offset = s.serverNow - Date.now();
      } catch (e) {
        fails++;
        if (fails >= 2) document.body.classList.add('disconnected');
        await new Promise(r => setTimeout(r, Math.min(5000, 1000 * fails)));
      }
    }
  }

  async function action(type, payload = {}) {
    const r = await fetch('/api/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bp': '1' }, body: JSON.stringify({ type, ...payload }) });
    const j = await r.json();
    if (!j.ok) { toast(j.error); throw new Error(j.error); }
    return j;
  }

  function toast(msg) {
    let t = document.getElementById('bp-toast');
    if (!t) { t = document.createElement('div'); t.id = 'bp-toast'; document.body.appendChild(t); }
    t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2200);
  }

  // 캐릭터별 상태 계산
  function charStatus(s, id) {
    const out = { banned: false, pickedBy: [], bannedBy: null, carried: s.carriedBans.includes(id), hidden: s.hidden.includes(id) };
    for (const a of s.actions) {
      if (a.char !== id) continue;
      if (a.type === 'ban') { out.banned = true; out.bannedBy = a.side; } else out.pickedBy.push(a.side);
    }
    const cur = s.current;
    out.available = !out.hidden && !out.carried && !out.banned && !(cur && (cur.type === 'ban' || s.rules.uniquePicks) && out.pickedBy.length);
    return out;
  }

  // 사이드별 슬롯 [{type, char|null, index, active}]
  function slots(s, side, type) {
    const res = [];
    s.sequence.forEach((q, i) => {
      if (q.side !== side || q.type !== type) return;
      const a = s.actions[i];
      res.push({ type, char: a ? a.char : null, index: i, active: i === s.step });
    });
    return res;
  }

  function charById(s, id) { return s.chars.find(c => c.id === id); }

  // 이미지가 있으면 사용, 없으면 텍스트 대체
  function portrait(c, cls = '') {
    const initials = c.name.split(/[\s-]+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
    return `<div class="portrait ${cls}" data-id="${c.id}">
      <span class="initials">${initials}</span>
      <img src="/char/${c.id}" alt="" onerror="this.remove()">
    </div>`;
  }

  function timeLeft() {
    if (!state) return null;
    const t = state.timer;
    if (t.endsAt) return Math.max(0, t.endsAt - (Date.now() + offset));
    if (t.remaining != null) return t.remaining;
    return null;
  }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const label = q => q ? `${q.side.toUpperCase()} ${q.type === 'ban' ? 'BAN' : 'PICK'}` : 'COMPLETE';

  return { connect, connectPoll, action, toast, onState: fn => listeners.push(fn), charStatus, slots, charById, portrait, timeLeft, esc, label, get state() { return state; } };
})();
