// Tekken 8 밴/픽 — 비방송 경기용 "밴/픽 방" 서버 (의존성 없음, Node 22+)
// 실행: node server.js → 운영자 대시보드 http://localhost:3100/admin.html
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { fetchTonamel } = require('./tonamel');
const { createBot } = require('./discord-bot');
const { loadEnv, setupLogging, createTunnel } = require('./runtime');

// 로그 파일(logs/) 저장을 먼저 켜고, 그다음 .env 설정을 읽음 (연결 방식·토큰 등. 사용설명서 참고)
const logLine = setupLogging(__dirname);
const ENV_LOADED = loadEnv(__dirname);

const PORT = Number(process.env.PORT) || 3100;          // 방송용(3000)과 동시에 실행 가능
const LAN = process.env.BP_LAN === '1';                 // 같은 와이파이 허용
const ONLINE = process.env.BP_ONLINE === '1';           // Cloudflare 터널로 인터넷 허용
const HOST = LAN ? '0.0.0.0' : '127.0.0.1';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const STATE_FILE = path.join(ROOT, 'rooms-state.json');
const CHAR_FILE = path.join(ROOT, 'config', 'characters.json');
const CHAR_ALIASES = { 'miary-zo': ['miari-zo', 'miaryzo'], 'roger-jr': ['roger-jr.', 'roger'], 'jack-8': ['jack8'], 'devil-jin': ['deviljin'], 'armor-king': ['armorking'] };
const FIRST_RULES = { alternate: '번갈아 (G1 P1 → G2 P2 → G3 P1)', loser: '이전 게임 패자', winner: '이전 게임 승자', p1: '항상 P1' };

const flip = s => (s === 'p1' ? 'p2' : 'p1');
const rid = () => crypto.randomBytes(4).toString('hex');
const rkey = () => crypto.randomBytes(9).toString('base64url');
function parseSeq(str) {
  const seq = String(str || '').toUpperCase().split(/[\s,>\-]+/).filter(Boolean).map(t => {
    const m = t.match(/^([12])([BP])$/);
    if (!m) throw new Error(`순서 입력 오류: "${t}" (예: 1B 2B 1B 2B 1B 2B)`);
    return { side: m[1] === '1' ? 'p1' : 'p2', type: m[2] === 'B' ? 'ban' : 'pick' };
  });
  if (!seq.length) throw new Error('순서가 비어 있습니다.');
  return seq;
}
let charsCache = null, charsMtime = 0;
function loadChars() {
  const m = fs.statSync(CHAR_FILE).mtimeMs;
  if (!charsCache || m !== charsMtime) { charsCache = JSON.parse(fs.readFileSync(CHAR_FILE, 'utf8')); charsMtime = m; }
  return charsCache;
}

// ---------------- 상태 ----------------
function defaultState() {
  return {
    tournament: '철권8 밴/픽 대회',
    tonamelUrl: '',
    // 방을 만들지 않을 Tonamel 경기 (reason: 'broadcast' = 방송 경기, 'deleted' = 운영자가 삭제)
    excluded: {},
    roster: [],          // 디스코드 명단 [{ name, value, id, label, note }]
    discordTrash: [],    // 삭제할 디스코드 채널 ID
    rules: { bestOf: 3, seqText: '1B 2B 1B 2B 1B 2B', firstRule: 'alternate', carry: true },
    rooms: {}, order: [], rev: 0,
  };
}
let S;
try { S = Object.assign(defaultState(), JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch { S = defaultState(); }
if (!S.excluded) S.excluded = {};
if (!S.roster) S.roster = [];
if (!S.discordTrash) S.discordTrash = [];
// 마지막으로 Tonamel에서 받은 확정 경기 (적용 시 이 데이터만 사용)
let lastFetch = null;
let saveT;
function save() { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(STATE_FILE, JSON.stringify(S, null, 2), () => {}), 200); }

function newRoom({ round, p1, p2 }) {
  const r = { id: rid(), round: round || '', p1: p1 || 'TBD', p2: p2 || 'TBD', keys: { p1: rkey(), p2: rkey(), spec: rkey() }, rev: 1, createdAt: Date.now(), updatedAt: null };
  resetRoom(r);
  return r;
}
function resetRoom(r) {
  Object.assign(r, { rules: { ...S.rules }, game: 1, firstSide: 'p1', score: { p1: 0, p2: 0 }, history: [], actions: [], carried: [], log: [] });
}
const winsNeeded = r => Math.floor(r.rules.bestOf / 2) + 1;
const winnerOf = r => r.score.p1 >= winsNeeded(r) ? 'p1' : r.score.p2 >= winsNeeded(r) ? 'p2' : null;
const seqOf = r => parseSeq(r.rules.seqText).map(q => ({ ...q, side: r.firstSide === 'p1' ? q.side : flip(q.side) }));
function currentOf(r) { if (winnerOf(r)) return null; return seqOf(r)[r.actions.length] || null; }
function lockedSet(r) { const s = new Set(r.carried); r.actions.forEach(a => s.add(a.char)); return s; }
function statusOf(r) {
  const w = winnerOf(r), cur = currentOf(r);
  if (w) return { code: 'done', text: `경기 종료 · ${r[w]} 승 (${r.score.p1}-${r.score.p2})` };
  if (cur) return { code: r.actions.length || r.history.length ? 'banning' : 'waiting', text: `G${r.game} ${cur.side.toUpperCase()} ${cur.type === 'ban' ? '밴' : '픽'} 차례 (${r[cur.side]}) · ${r.actions.length}/${seqOf(r).length}` };
  return { code: 'playing', text: `G${r.game} 경기 중 · 결과 입력 대기` };
}
function nextFirst(r, winner) {
  switch (r.rules.firstRule) { case 'loser': return flip(winner); case 'winner': return winner; case 'p1': return 'p1'; default: return flip(r.firstSide); }
}
const nameOf = id => (loadChars().find(c => c.id === id) || {}).name || id;
function log(r, who, text) { r.log.push({ t: Date.now(), who, text }); if (r.log.length > 200) r.log.shift(); }

// 방 단위 동작 (who: 'p1' | 'p2' | 'admin')
const roomOps = {
  select(r, who, { char }) {
    const cur = currentOf(r);
    if (!cur) throw new Error(winnerOf(r) ? '경기가 끝났습니다.' : '이번 게임 밴이 끝났습니다. 경기 후 결과를 입력하세요.');
    if (who !== 'admin' && who !== cur.side) throw new Error('상대 차례입니다.');
    if (!loadChars().some(c => c.id === char)) throw new Error('알 수 없는 캐릭터');
    if (lockedSet(r).has(char)) throw new Error('이미 밴된 캐릭터입니다.');
    r.actions.push({ side: cur.side, type: cur.type, char, t: Date.now() });
    log(r, who, `G${r.game} ${r[cur.side]} ${cur.type === 'ban' ? '밴' : '픽'} → ${nameOf(char)}`);
  },
  // 선수: 자기 마지막 밴만, 상대가 아직 다음 밴을 하지 않았을 때
  undoBan(r, who) {
    const last = r.actions[r.actions.length - 1];
    if (!last) throw new Error('취소할 밴이 없습니다.');
    if (who !== 'admin' && last.side !== who) throw new Error('상대가 이미 다음 밴을 했거나, 마지막 밴이 내 것이 아닙니다.');
    r.actions.pop();
    log(r, who, `G${r.game} ${r[last.side]} 밴 취소 (${nameOf(last.char)})`);
  },
  gameWin(r, who, { side }) {
    if (side !== 'p1' && side !== 'p2') throw new Error('승자를 선택하세요.');
    if (winnerOf(r)) throw new Error('경기가 이미 끝났습니다.');
    if (currentOf(r) && who !== 'admin') throw new Error('밴이 끝난 뒤에 결과를 입력할 수 있습니다.');
    r.history.push({ game: r.game, winner: side, first: r.firstSide, actions: r.actions, carried: [...r.carried], by: who, t: Date.now() });
    r.score[side]++;
    if (r.rules.carry) r.actions.forEach(a => { if (a.type === 'ban') r.carried.push(a.char); });
    log(r, who, `G${r.game} 결과: ${r[side]} 승 (${r.score.p1}-${r.score.p2})`);
    r.actions = [];
    if (!winnerOf(r)) { r.game++; r.firstSide = nextFirst(r, side); }
  },
  // 선수: 다음 게임 밴이 시작되기 전까지만 마지막 결과 취소 가능
  undoGame(r, who) {
    const h = r.history[r.history.length - 1];
    if (!h) throw new Error('취소할 결과가 없습니다.');
    if (who !== 'admin' && r.actions.length) throw new Error('다음 게임 밴이 이미 시작되어 취소할 수 없습니다. 운영자에게 문의하세요.');
    r.history.pop(); r.score[h.winner]--;
    Object.assign(r, { game: h.game, firstSide: h.first, carried: h.carried, actions: h.actions });
    log(r, who, `G${h.game} 결과 취소`);
  },
  swap(r, who) {
    if (who !== 'admin') throw new Error('권한 없음');
    [r.p1, r.p2] = [r.p2, r.p1]; [r.keys.p1, r.keys.p2] = [r.keys.p2, r.keys.p1];
    const sw = a => ({ ...a, side: flip(a.side) });
    r.actions = r.actions.map(sw); r.firstSide = flip(r.firstSide); r.score = { p1: r.score.p2, p2: r.score.p1 };
    r.history = r.history.map(h => ({ ...h, winner: flip(h.winner), first: flip(h.first), actions: h.actions.map(sw) }));
    log(r, who, '좌우 교체');
  },
};

// ---------------- 변경 알림 (롱폴링) ----------------
const waiters = { admin: new Set(), room: new Map() }; // room: id -> Set
function touch(r) {
  if (r) { r.rev++; r.updatedAt = Date.now(); for (const w of [...(waiters.room.get(r.id) || [])]) w(); }
  S.rev++; for (const w of [...waiters.admin]) w();
  save();
  if (typeof bot !== 'undefined' && bot) bot.kick();
}
// 대시보드만 갱신 (디스코드 상태 변경 등)
function touchAdmin() { S.rev++; for (const w of [...waiters.admin]) w(); }
function waitFor(set, req, res, ready, respond) {
  if (ready()) return respond();
  let done = false;
  const fire = () => { if (done) return; done = true; set.delete(fire); clearTimeout(t); respond(); };
  const t = setTimeout(fire, 25000);
  set.add(fire);
  req.on('close', () => { done = true; set.delete(fire); clearTimeout(t); });
}

function roomView(r, mySide) {
  const cur = currentOf(r), w = winnerOf(r);
  return {
    id: r.id, tournament: S.tournament, round: r.round, p1: r.p1, p2: r.p2, mySide,
    rules: r.rules, firstRules: FIRST_RULES, winsNeeded: winsNeeded(r),
    game: r.game, firstSide: r.firstSide, score: r.score, sequence: seqOf(r), step: r.actions.length,
    actions: r.actions, carried: r.carried, history: r.history.map(({ carried, ...h }) => h),
    current: cur, matchWinner: w, status: statusOf(r), log: r.log.slice(-30), rev: r.rev, chars: loadChars(),
  };
}
function adminView() {
  const base = publicBase();
  return {
    tournament: S.tournament, tonamelUrl: S.tonamelUrl, rules: S.rules, firstRules: FIRST_RULES, rev: S.rev,
    discord: { ...bot.status(), config: bot.publicConfig(), roster: S.roster,
      unmatched: [...new Set(S.order.map(id => S.rooms[id]).filter(r => r && !(r.discord && r.discord.deleted)).flatMap(r => [r.p1, r.p2]).filter(n => n && n !== 'TBD' && !idOf(n)))] },
    excluded: Object.entries(S.excluded).map(([tonamelId, x]) => ({ tonamelId, ...x })).sort((a, b) => b.at - a.at),
    mode: ONLINE ? 'online' : LAN ? 'lan' : 'local', tunnel, base,
    rooms: S.order.filter(id => S.rooms[id]).map(id => {
      const r = S.rooms[id];
      const link = k => base ? `${base}/room.html?r=${r.id}&key=${k}` : null;
      const dc = r.discord || {}, miss = [r.p1, r.p2].filter(n => !idOf(n));
      const discord = dc.error ? { state: 'error', text: dc.error } : dc.lost ? { state: 'lost', text: '채널이 없어짐' } : dc.deleted ? { state: 'deleted', text: '삭제됨' }
        : dc.deleteAt ? { state: 'scheduled', text: '삭제 예정 ' + new Date(dc.deleteAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }), deleteAt: dc.deleteAt }
        : dc.channelId ? (miss.length ? { state: 'missing', text: '미연결: ' + miss.join(', ') } : { state: 'ok', text: '채널 생성됨' }) : { state: 'none', text: miss.length ? '미연결: ' + miss.join(', ') : '생성 대기' };
      return { id: r.id, tonamel: !!r.tonamelId, discord, round: r.round, p1: r.p1, p2: r.p2, score: r.score, game: r.game, status: statusOf(r), updatedAt: r.updatedAt,
        bans: r.history.reduce((n, h) => n + h.actions.length, 0) + r.actions.length,
        links: { p1: link(r.keys.p1), p2: link(r.keys.p2), spec: link(r.keys.spec) }, localSpec: `/room.html?r=${r.id}&key=${r.keys.spec}` };
    }),
  };
}
function publicBase() {
  if (tunnel.url) return tunnel.url;
  if (LAN) { const ip = lanIPs()[0]; if (ip) return `http://${ip}:${PORT}`; }
  return null;
}

// ---------------- 운영자 동작 ----------------
const adminOps = {
  setTournament({ name }) { S.tournament = String(name || '').slice(0, 80); },
  setRules({ bestOf, seqText, firstRule, carry }) {
    const r = { ...S.rules };
    if (bestOf) r.bestOf = Math.max(1, Number(bestOf) | 1);
    if (seqText !== undefined) { parseSeq(seqText); r.seqText = String(seqText).toUpperCase().trim().replace(/\s+/g, ' '); }
    if (firstRule && FIRST_RULES[firstRule]) r.firstRule = firstRule;
    if (carry !== undefined) r.carry = !!carry;
    S.rules = r;
    // 아직 시작하지 않은 방에는 새 규칙 적용
    for (const id of S.order) { const x = S.rooms[id]; if (x && !x.actions.length && !x.history.length) { x.rules = { ...r }; x.rev++; for (const w of [...(waiters.room.get(x.id) || [])]) w(); } }
  },
  importBracket({ matches, replace }) {
    if (replace) { S.rooms = {}; S.order = []; }
    let added = 0;
    for (const m of matches || []) {
      if (m.tonamelId && S.order.some(id => S.rooms[id] && S.rooms[id].tonamelId === m.tonamelId)) continue;   // 이미 만든 Tonamel 경기
      const r = newRoom(m); if (m.tonamelId) r.tonamelId = m.tonamelId;
      S.rooms[r.id] = r; S.order.push(r.id); added++;
      if (adminOps._created) adminOps._created.push(r.id);
    }
    return added;
  },
  deleteRoom({ id, asBroadcast }) {
    const r = S.rooms[id]; if (!r) return;
    // Tonamel 경기는 기억해 두어 다시 가져와도 방이 생기지 않게 함
    if (r.tonamelId) S.excluded[r.tonamelId] = { reason: asBroadcast ? 'broadcast' : 'deleted', round: r.round, p1: r.p1, p2: r.p2, at: Date.now() };
    if (r.discord && r.discord.channelId) S.discordTrash.push(r.discord.channelId);
    delete S.rooms[id]; S.order = S.order.filter(x => x !== id);
  },
  // 디스코드 채널 다시 만들기 (기존 채널은 삭제)
  discordRecreate({ id }) {
    const r = S.rooms[id]; if (!r) throw new Error('방 없음');
    if (r.discord && r.discord.channelId) S.discordTrash.push(r.discord.channelId);
    r.discord = {};
  },
  // 방송/제외 목록에서 꺼내기: makeRoom이면 바로 방 생성, 아니면 다음 가져오기 때 다시 선택
  unexclude({ tonamelId, makeRoom }) {
    const x = S.excluded[tonamelId]; if (!x) throw new Error('목록에 없습니다.');
    delete S.excluded[tonamelId];
    if (makeRoom) adminOps.importBracket({ matches: [{ round: x.round, p1: x.p1, p2: x.p2, tonamelId }] });
  },
  editRoom({ id, round, p1, p2 }) { const r = S.rooms[id]; if (!r) throw new Error('방 없음'); if (round !== undefined) r.round = round; if (p1) r.p1 = p1; if (p2) r.p2 = p2; },
  resetRoom({ id }) { const r = S.rooms[id]; if (!r) throw new Error('방 없음'); resetRoom(r); log(r, 'admin', '경기 초기화'); },
  rotateKeys({ id }) { const r = S.rooms[id]; if (!r) throw new Error('방 없음'); r.keys = { p1: rkey(), p2: rkey(), spec: rkey() }; },
  room({ id, op, ...p }) { const r = S.rooms[id]; if (!r) throw new Error('방 없음'); if (!roomOps[op]) throw new Error('알 수 없는 동작'); roomOps[op](r, 'admin', p); },
};

// ---------------- 보안 ----------------
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'cdn-loop', 'true-client-ip'];
const viaProxy = req => PROXY_HEADERS.some(h => req.headers[h] !== undefined);
const hostName = req => String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
function lanIPs() { return Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address); }
// 운영자 = 방송 PC 자신 (루프백 + 프록시 헤더 없음 + Host가 localhost)
const isAdmin = req => LOOPBACK.includes(req.socket.remoteAddress) && !viaProxy(req) && LOCAL_HOSTS.includes(hostName(req));
function sameOrigin(req) {
  if (req.headers['x-bp'] !== '1') return false;
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
const keyEq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// 방 + 키 → 역할 (p1 | p2 | spec)
function auth(id, key) {
  const r = S.rooms[String(id || '')]; if (!r) return null;
  for (const role of ['p1', 'p2', 'spec']) if (keyEq(String(key || ''), r.keys[role])) return { r, role };
  return null;
}
const clientIP = req => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const bad = new Map();
const limited = req => { const b = bad.get(clientIP(req)); return b && b.until > Date.now() && b.n >= 30; };
function fail(req) { const ip = clientIP(req), now = Date.now(); const b = bad.get(ip) && bad.get(ip).until > now ? bad.get(ip) : { n: 0, until: now + 600000 }; b.n++; bad.set(ip, b); }

// ---------------- Cloudflare 터널 — 임시 주소/고정 주소는 .env의 TUNNEL_MODE로 선택 ----------------
const tunnelCtl = createTunnel({
  root: ROOT, port: PORT, logLine, extraCandidates: [path.join(ROOT, '..', 'tekken8-banpick', 'cloudflared.exe')],
  onChange: () => touch(), onUrlChanged: () => onTunnelUrlChanged(),
});
const tunnel = tunnelCtl.state;
// 임시 주소가 다시 연결되며 바뀐 경우: 진행 중인 방의 디스코드 채널에 새 링크를 받으라고 알림
function onTunnelUrlChanged() {
  console.log('  ⚠ 온라인 주소가 바뀌었습니다. 이전 선수 링크는 더 이상 열리지 않습니다. 새 링크를 다시 보내 주세요.');
  for (const id of S.order) {
    const r = S.rooms[id];
    if (!r || winnerOf(r) || !r.discord || !r.discord.channelId || r.discord.deleted) continue;
    const ids = [idOf(r.p1), idOf(r.p2)].filter(Boolean);
    bot.notify(r.discord.channelId, `${ids.map(x => `<@${x}>`).join(' ')} 🔌 **서버 연결이 다시 이어지면서 링크 주소가 바뀌었습니다.** 위의 **🔗 내 밴/픽 링크 받기** 버튼을 다시 눌러 새 링크로 접속해 주세요. (진행 상황은 그대로입니다)`, ids);
  }
}
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(s => process.on(s, () => { tunnelCtl.stop(); process.exit(0); }));

// ---------------- HTTP ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
const json = (res, code, obj) => { if (res.writableEnded) return; res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
function readBody(req) {
  return new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(new Error('잘못된 요청')); } }); });
}
const REMOTE_FILES = new Set(['/room.html', '/common.js', '/style-panel.css', '/favicon.ico']);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const P = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
  const admin = isAdmin(req);
  if (!admin) {
    if (!(LAN || (ONLINE && viaProxy(req)))) { res.writeHead(403); return res.end('Forbidden'); }
    if (!REMOTE_FILES.has(P) && !P.startsWith('/char/') && !P.startsWith('/api/room/')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('운영자 화면은 운영 PC에서만 열 수 있습니다.');
    }
  }
  try {
    // ----- 선수/관전 -----
    if (P === '/api/room/poll' || P === '/api/room/state') {
      if (limited(req)) return json(res, 429, { ok: false, error: '잠시 후 다시 시도하세요.' });
      const a = auth(url.searchParams.get('r'), url.searchParams.get('key'));
      if (!a) { fail(req); return json(res, 403, { ok: false, error: '유효하지 않은 링크입니다. 운영자에게 링크를 다시 받으세요.' }); }
      const rev = Number(url.searchParams.get('rev'));
      if (P === '/api/room/state') return json(res, 200, roomView(a.r, a.role));
      if (!waiters.room.has(a.r.id)) waiters.room.set(a.r.id, new Set());
      return waitFor(waiters.room.get(a.r.id), req, res, () => !S.rooms[a.r.id] || a.r.rev !== rev,
        () => S.rooms[a.r.id] ? json(res, 200, roomView(a.r, a.role)) : json(res, 403, { ok: false, error: '방이 삭제되었습니다.' }));
    }
    if (P === '/api/room/action' && req.method === 'POST') {
      if (limited(req)) return json(res, 429, { ok: false, error: '잠시 후 다시 시도하세요.' });
      const { r: id, key, op, ...p } = await readBody(req);
      const a = auth(id, key);
      if (!a) { fail(req); return json(res, 403, { ok: false, error: '유효하지 않은 링크입니다.' }); }
      if (a.role === 'spec') return json(res, 403, { ok: false, error: '관전 링크로는 조작할 수 없습니다.' });
      if (!['select', 'undoBan', 'gameWin', 'undoGame'].includes(op)) return json(res, 400, { ok: false, error: '알 수 없는 동작' });
      roomOps[op](a.r, a.role, p);
      logLine(`방 ${a.r.id} ${a.role.toUpperCase()} ${op}${p.char ? ' ' + p.char : ''}${p.side ? ' ' + p.side : ''}`);
      touch(a.r);
      return json(res, 200, { ok: true });
    }
    // ----- 운영자 -----
    if (P.startsWith('/api/admin')) {
      if (!admin || !sameOrigin(req)) return json(res, 403, { ok: false, error: '운영 PC에서만 가능합니다.' });
      if (P === '/api/admin/poll') { const rev = Number(url.searchParams.get('rev')); return waitFor(waiters.admin, req, res, () => S.rev !== rev, () => json(res, 200, adminView())); }
      // Tonamel 1단계: 대진이 확정된 경기 목록만 받아서 보여줌 (방은 아직 만들지 않음)
      if (P === '/api/admin/tonamel/preview' && req.method === 'POST') {
        const { url: tUrl } = await readBody(req);
        let t;
        try { t = await fetchTonamel(tUrl); }
        catch (e) { throw new Error(/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT/i.test(String(e.cause && e.cause.code || e.message)) ? 'Tonamel에 연결할 수 없습니다. 인터넷 연결을 확인하세요.' : e.message); }
        S.tonamelUrl = String(tUrl).trim(); save();
        const roomOf = id => S.order.map(x => S.rooms[x]).find(r => r && r.tonamelId === id);
        const items = t.playable.map(m => {
          const room = roomOf(m.id), ex = S.excluded[m.id];
          return { id: m.id, side: m.side, round: `${m.roundName} #${m.code}`, p1: m.p1, p2: m.p2, state: room ? 'room' : ex ? ex.reason : 'new' };
        });
        // 패자조 경기는 방송하지 않으므로 선택 없이 바로 방 생성
        const losers = items.filter(i => i.side === 'LOSERS' && i.state === 'new');
        adminOps._created = [];
        adminOps.importBracket({ matches: losers.map(m => ({ round: m.round, p1: m.p1, p2: m.p2, tonamelId: m.id })) });
        const created = adminOps._created; adminOps._created = null;
        losers.forEach(i => { i.state = 'room'; i.auto = true; });
        if (created.length) touch();
        lastFetch = { at: Date.now(), byId: new Map(items.map(i => [i.id, i])) };
        return json(res, 200, { ok: true, title: t.title, counts: t.counts, items, autoLosers: created.length, created });
      }
      // Tonamel 2단계: 운영자가 고른 대로 방 생성 / 방송 경기 지정
      if (P === '/api/admin/tonamel/apply' && req.method === 'POST') {
        const { rooms = [], broadcast = [] } = await readBody(req);
        if (!lastFetch || Date.now() - lastFetch.at > 30 * 60000) throw new Error('목록이 오래되었습니다. Tonamel에서 다시 가져와 주세요.');
        const pick = ids => ids.map(id => lastFetch.byId.get(id)).filter(Boolean);
        for (const m of pick(broadcast)) {
          if (S.order.some(x => S.rooms[x] && S.rooms[x].tonamelId === m.id)) continue;   // 이미 방이 있으면 건드리지 않음
          S.excluded[m.id] = { reason: 'broadcast', round: m.round, p1: m.p1, p2: m.p2, at: Date.now() };
        }
        const toCreate = pick(rooms).filter(m => !broadcast.includes(m.id));
        toCreate.forEach(m => delete S.excluded[m.id]);
        adminOps._created = [];
        const added = adminOps.importBracket({ matches: toCreate.map(m => ({ round: m.round, p1: m.p1, p2: m.p2, tonamelId: m.id })) });
        const created = adminOps._created; adminOps._created = null;
        touch();
        return json(res, 200, { ok: true, added, broadcast: pick(broadcast).length, created });
      }
      // 디스코드 설정
      if (P === '/api/admin/discord/recheck' && req.method === 'POST') {
        const problems = await bot.recheck();
        for (const id of S.order) { const r = S.rooms[id]; if (r && r.discord && r.discord.error) r.discord.error = null; }   // 오류 난 방은 바로 다시 시도
        touch();
        return json(res, 200, { ok: true, problems });
      }
      if (P === '/api/admin/discord/config' && req.method === 'POST') { bot.setConfig(await readBody(req)); touchAdmin(); return json(res, 200, { ok: true }); }
      // 디스코드 명단: "엔트리 네임, 디스코드(사용자 ID 또는 사용자명)" 한 줄씩
      if (P === '/api/admin/discord/roster' && req.method === 'POST') {
        const { text, replace } = await readBody(req);
        const rows = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
          const i = l.includes('\t') ? l.lastIndexOf('\t') : l.lastIndexOf(',');
          return i < 0 ? null : { name: l.slice(0, i).trim().replace(/^"|"$/g, ''), value: l.slice(i + 1).trim().replace(/^"|"$/g, '') };
        }).filter(x => x && x.name && !/^(엔트리|entry|이름|name)/i.test(x.name));
        if (!rows.length) throw new Error('"엔트리 네임, 디스코드" 형식의 줄을 찾지 못했습니다.');
        const list = replace ? [] : S.roster.slice();
        let good = 0;
        for (const row of rows) {
          const r = await bot.resolve(row.value);
          if (r.id) good++;
          const ent = { name: row.name, value: row.value, id: r.id, label: r.label || '', note: r.note || '' };
          const k = normName(row.name), at = list.findIndex(x => normName(x.name) === k);
          if (at >= 0) list[at] = ent; else list.push(ent);
        }
        S.roster = list; touch();
        return json(res, 200, { ok: true, total: rows.length, linked: good });
      }
      if (P === '/api/admin/action' && req.method === 'POST') {
        const { type, ...p } = await readBody(req);
        if (!adminOps[type]) throw new Error('알 수 없는 동작: ' + type);
        adminOps[type](p);
        logLine(`운영 조작: ${type}${p.id ? ' 방 ' + p.id : ''}${p.op ? ' ' + p.op : ''}`);
        touch(p.id && S.rooms[p.id]);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { ok: false });
    }
  } catch (e) { return json(res, 400, { ok: false, error: e.message }); }

  // ----- 캐릭터 이미지 -----
  if (P.startsWith('/char/')) {
    const norm = n => n.toLowerCase().replace(/[\s_]+/g, '-');
    const id = norm(decodeURIComponent(P.slice(6))).replace(/[^a-z0-9.-]/g, '');
    const dir = path.join(PUBLIC, 'img', 'characters');
    const names = new Set([id, ...(CHAR_ALIASES[id] || [])]);
    let file = null;
    try { const files = fs.readdirSync(dir); for (const e of ['.webp', '.png', '.jpg', '.jpeg', '.gif']) { file = files.find(f => path.extname(f).toLowerCase() === e && names.has(norm(path.basename(f, path.extname(f))))); if (file) break; } } catch {}
    if (!id || !file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()], 'Cache-Control': 'max-age=3600' });
    return fs.createReadStream(path.join(dir, file)).pipe(res);
  }
  // ----- 정적 파일 -----
  let p = decodeURIComponent(P); if (p === '/') p = '/admin.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

// ---------------- 디스코드 봇 ----------------
const normName = n => String(n || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
function idOf(name) { const k = normName(name); const e = S.roster.find(x => normName(x.name) === k && x.id); return e ? e.id : null; }
function roomInfo(r) {
  const toks = r.rules.seqText.split(' ');
  const totalBans = toks.filter(t => /B$/.test(t)).length, eachBans = toks.filter(t => t === '1B').length;
  const bo = r.rules.bestOf === 1 ? '단판' : `${r.rules.bestOf}판 ${winsNeeded(r)}선승`;
  const rulesText = `${bo} · 게임당 밴 ${totalBans}회 (번갈아 ${eachBans}회씩)${r.rules.carry ? ' · 이전 게임 밴 누적' : ''}`;
  let a = 0, b = 0;
  const banList = (h, side) => h.actions.filter(x => x.side === side).map(x => nameOf(x.char)).join(', ') || '-';
  const history = r.history.map(h => { if (h.winner === 'p1') a++; else b++; return { game: h.game, winnerName: r[h.winner], scoreText: `${r.p1} ${a} : ${b} ${r.p2}`, bansText: `${r.p1} 밴: ${banList(h, 'p1')} / ${r.p2} 밴: ${banList(h, 'p2')}` }; });
  const w = winnerOf(r), last = r.log[r.log.length - 1];
  return {
    code: (r.round.match(/#(\S+)/) || [])[1] || '', round: r.round || '경기', tournament: S.tournament, rulesText, history,
    keysSig: [r.keys.p1.slice(0, 6), r.keys.p2.slice(0, 6)].sort().join(''),   // 좌우 교체는 '재발급'으로 보지 않음 scoreText: `${r.score.p1} : ${r.score.p2}`,
    winnerName: w ? r[w] : null, reset: !!(last && last.text === '경기 초기화'),
    summaryText: r.history.map(h => `G${h.game} (승: ${r[h.winner]}) — ${r.p1} 밴: ${banList(h, 'p1')} / ${r.p2} 밴: ${banList(h, 'p2')}`).join('\n'),
  };
}
function linkReply(roomId, uid, isStaff) {
  const r = S.rooms[roomId];
  if (!r) return '이 경기는 더 이상 진행되지 않습니다.';
  const side = idOf(r.p1) === uid ? 'p1' : idOf(r.p2) === uid ? 'p2' : null;
  const base = publicBase();
  if (side) {
    if (!base) return '⚠ 지금은 밴/픽 서버가 온라인 모드가 아니어서 링크를 드릴 수 없습니다. 운영진에게 알려 주세요.';
    return `**${r.round}** ${r.p1} vs ${r.p2}\n당신은 **${side.toUpperCase()} (${r[side]})** 입니다.\n🔗 ${base}/room.html?r=${r.id}&key=${r.keys[side]}\n\n이 링크는 **본인 전용**입니다. 다른 사람에게 공유하지 마세요.`;
  }
  if (isStaff) return base ? `운영진 관전 링크 (보기 전용)\n👁 ${base}/room.html?r=${r.id}&key=${r.keys.spec}` : '⚠ 밴/픽 서버가 온라인 모드가 아닙니다.';
  return '이 경기의 선수만 링크를 받을 수 있습니다.';
}
const bot = createBot({
  root: ROOT, state: () => S, rooms: () => S.order.map(id => S.rooms[id]).filter(Boolean),
  save, changed: touchAdmin, idOf, info: roomInfo, linkReply,
});

server.on('error', e => { console.error('  ✖ 서버를 시작할 수 없습니다:', e.message); if (e.code === 'EADDRINUSE') console.error('  ✖ ' + PORT + '번 포트를 이미 쓰고 있습니다. 서버 창이 이미 켜져 있는지 확인하세요.'); setTimeout(() => process.exit(1), 300); });
server.listen(PORT, HOST, () => {
  const mode = ONLINE ? '온라인 모드' : LAN ? '같은 와이파이 모드' : '이 PC 전용 모드 (테스트용)';
  console.log(`\n  Tekken 8 밴/픽 방 서버 실행 중  [${mode}]`);
  console.log(`  ▸ 운영자 대시보드  http://localhost:${PORT}/admin.html`);
  console.log('  ▸ 로그 파일       logs 폴더 (문제가 생기면 이 파일을 확인)');
  console.log('  ※ 이 검은 창 안을 마우스로 클릭하지 마세요 (클릭하면 서버가 멈출 수 있음 → Enter 키로 풀기)');
  if (ENV_LOADED) console.log('  ▸ 설정 파일 .env 를 읽었습니다');
  bot.start();
  if (ONLINE) tunnelCtl.start();
  else if (!LAN) console.log('  ▸ 선수에게 링크를 보내려면 start-online.bat 으로 실행하세요\n');
});
