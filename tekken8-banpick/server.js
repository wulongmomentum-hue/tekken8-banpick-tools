// Tekken 8 Ban/Pick overlay server — 의존성 없음 (Node 22+: 디스코드 봇의 내장 WebSocket, .env 읽기)
// 실행: node server.js  → http://localhost:3000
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

const PORT = Number(process.env.PORT) || 3000;
// 기본: 이 PC에서만 접속 가능
//  BP_LAN=1    → 같은 와이파이의 태블릿 허용 (start-lan.bat)
//  BP_ONLINE=1 → Cloudflare 터널로 인터넷에서 선수 접속 허용 (start-online.bat)
const LAN = process.env.BP_LAN === '1';
const ONLINE = process.env.BP_ONLINE === '1';
const HOST = LAN ? '0.0.0.0' : '127.0.0.1';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const STATE_FILE = path.join(ROOT, 'state.json');
const CHAR_FILE = path.join(ROOT, 'config', 'characters.json');
// 이미지 파일명 별칭 (id → 허용할 다른 표기)
const CHAR_ALIASES = { 'miary-zo': ['miari-zo', 'miaryzo'], 'roger-jr': ['roger-jr.', 'roger'], 'jack-8': ['jack8'], 'devil-jin': ['deviljin'], 'armor-king': ['armorking'] };

const PRESETS = {
  'ban6': { name: '게임당 밴 6회 (1B 2B 1B 2B 1B 2B)', seq: '1B 2B 1B 2B 1B 2B' },
  'ban4': { name: '게임당 밴 4회 (1B 2B 1B 2B)', seq: '1B 2B 1B 2B' },
  'ban2': { name: '게임당 밴 2회 (1B 2B) — 각자 1밴', seq: '1B 2B' },
  'ban6-snake': { name: '스네이크 밴 6회 (1B 2B 2B 1B 1B 2B)', seq: '1B 2B 2B 1B 1B 2B' },
};
// 다음 게임 선밴 규칙
const FIRST_RULES = { alternate: '번갈아 (G1 P1 → G2 P2 → G3 P1)', loser: '이전 게임 패자', winner: '이전 게임 승자', p1: '항상 P1' };

function parseSeq(str) {
  return String(str || '').toUpperCase().split(/[\s,>\-]+/).filter(Boolean).map(t => {
    const m = t.match(/^([12])\s*([BP])$/) || t.match(/^P?([12])([BP])$/);
    if (!m) throw new Error(`순서 입력 오류: "${t}" (예: 1B 2B 1B 2B 1B 2B)`);
    return { side: m[1] === '1' ? 'p1' : 'p2', type: m[2] === 'B' ? 'ban' : 'pick' };
  });
}
function seqToString(seq) {
  return seq.map(s => (s.side === 'p1' ? '1' : '2') + (s.type === 'ban' ? 'B' : 'P')).join(' ');
}
const flip = side => (side === 'p1' ? 'p2' : 'p1');

function loadChars() {
  return JSON.parse(fs.readFileSync(CHAR_FILE, 'utf8'));
}

function newKeys() { return { p1: crypto.randomBytes(6).toString('hex'), p2: crypto.randomBytes(6).toString('hex') }; }

function defaultState() {
  return {
    tournament: '철권8 밴/픽 대회',
    tonamelUrl: '',
    round: 'Winners Round 1',
    p1: { name: 'PLAYER 1', team: '', score: 0 },
    p2: { name: 'PLAYER 2', team: '', score: 0 },
    bestOf: 3,               // 3판 2선승
    game: 1,                 // 현재 게임 번호
    firstSide: 'p1',         // 이번 게임 선밴
    firstRule: 'alternate',
    history: [],             // 끝난 게임 [{game, winner, first, actions}]
    baseSequence: parseSeq(PRESETS.ban6.seq),   // 선밴=P1 기준 순서
    sequence: parseSeq(PRESETS.ban6.seq),       // 이번 게임 실제 순서
    sequenceText: PRESETS.ban6.seq,
    actions: [],             // [{side,type,char}]
    rules: { uniquePicks: true, bansCarry: true },   // bansCarry: 한 경기 동안 밴 누적
    rulesV: 2,
    carriedBans: [],
    timer: { duration: 30, endsAt: null, remaining: null },
    matches: [],
    participants: [],
    currentMatchId: null,
    hidden: [],
    keys: newKeys(),
    roster: [],             // 디스코드 명단 [{ name, value, id, label, note }]
    discordTrash: [],       // 삭제할 디스코드 채널 ID        // 선수 링크용 비밀키 (외부에 노출되지 않음)
    scoreboard: { skin: 'default', showRound: true, anim: 'slide', replay: 0 },   // 경기 중 점수판 (ADR-0007, 등장 애니메이션 ADR-0009)
    rev: 0,
  };
}

let state;
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  state = Object.assign(defaultState(), saved);
  if (saved.rulesV !== 2) { state.rules = { ...state.rules, bansCarry: true }; state.rulesV = 2; } // 이전 버전 상태 파일 → 누적 룰 적용
  if (!saved.baseSequence) state = { ...state, ...defaultState(), matches: state.matches, participants: state.participants }; // 구버전 상태 파일
} catch { state = defaultState(); }
if (!state.keys || !state.keys.p1) state.keys = newKeys();
if (!state.roster) state.roster = [];
if (!state.discordTrash) state.discordTrash = [];
if (!state.scoreboard) state.scoreboard = { skin: 'default', showRound: true };
if (!state.scoreboard.anim) state.scoreboard.anim = 'slide';
if (!state.scoreboard.replay) state.scoreboard.replay = 0;

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), () => {}), 200);
}

const winsNeeded = () => Math.floor(state.bestOf / 2) + 1;
function matchWinner() {
  if (state.p1.score >= winsNeeded()) return 'p1';
  if (state.p2.score >= winsNeeded()) return 'p2';
  return null;
}

const clients = new Set();
const pollers = new Set();   // 롱폴링 대기 (터널/프록시 환경용)
function publicState() {
  const chars = loadChars();
  const step = state.actions.length;
  const winner = matchWinner();
  const current = winner ? null : state.sequence[step] || null;
  const { keys, roster, discordTrash, ...safe } = state;   // 비밀키·디스코드 명단은 내보내지 않음
  safe.matches = state.matches.map(({ discord, result, ...m }) => ({ ...m, deployed: !!m.deploy }));
  return { ...safe, chars, presets: PRESETS, firstRules: FIRST_RULES, step, current, done: !current,
    winsNeeded: winsNeeded(), matchWinner: winner, serverNow: Date.now() };
}
function broadcast() {
  state.rev++;
  save();
  const json = JSON.stringify(publicState());
  const data = `data: ${json}\n\n`;
  for (const res of clients) res.write(data);
  // 롱폴링 대기 중인 선수 화면에 즉시 응답
  for (const w of [...pollers]) w(json);
  if (typeof bot !== 'undefined' && bot) bot.kick();
}

function startTurnTimer() {
  if (state.timer.duration > 0 && state.sequence[state.actions.length] && !matchWinner()) {
    state.timer.endsAt = Date.now() + state.timer.duration * 1000;
    state.timer.remaining = null;
  } else {
    state.timer.endsAt = null;
  }
}

function applySequence() {
  state.sequence = state.baseSequence.map(q => ({ ...q, side: state.firstSide === 'p1' ? q.side : flip(q.side) }));
}

function resetGame() {
  state.actions = [];
  state.timer.endsAt = null;
  state.timer.remaining = null;
  applySequence();
}

function nextFirst(winner) {
  const lastFirst = state.firstSide;
  switch (state.firstRule) {
    case 'loser': return flip(winner);
    case 'winner': return winner;
    case 'p1': return 'p1';
    default: return flip(lastFirst);
  }
}

function unavailable(charId, type) {
  const used = new Set(state.carriedBans);
  for (const a of state.actions) {
    if (a.type === 'ban') used.add(a.char);
    else if (state.rules.uniquePicks || type === 'ban') used.add(a.char);
  }
  return used.has(charId);
}

function applyMatch(m) {
  state.currentMatchId = m.id;
  state.round = m.round || state.round;
  state.p1 = { ...state.p1, name: m.p1 || 'TBD', team: '', score: 0 };
  state.p2 = { ...state.p2, name: m.p2 || 'TBD', team: '', score: 0 };
  state.game = 1; state.history = []; state.firstSide = 'p1'; state.carriedBans = [];
  resetGame();
}

const handlers = {
  select({ char, side }) {
    if (matchWinner()) throw new Error('경기가 이미 끝났습니다.');
    const cur = state.sequence[state.actions.length];
    if (!cur) throw new Error('이번 게임 밴이 이미 끝났습니다.');
    if (side && side !== cur.side) throw new Error(`지금은 ${cur.side.toUpperCase()} 차례입니다.`);
    if (!loadChars().find(c => c.id === char)) throw new Error('알 수 없는 캐릭터');
    if (unavailable(char, cur.type)) throw new Error('이미 밴된 캐릭터입니다.');
    state.actions.push({ side: cur.side, type: cur.type, char });
    startTurnTimer();
  },
  random({ side }) {
    const cur = state.sequence[state.actions.length];
    if (!cur || matchWinner()) throw new Error('선택할 차례가 없습니다.');
    if (side && side !== cur.side) throw new Error('차례가 아닙니다.');
    const pool = loadChars().filter(c => !state.hidden.includes(c.id) && !unavailable(c.id, cur.type));
    if (!pool.length) throw new Error('선택 가능한 캐릭터 없음');
    handlers.select({ char: pool[Math.floor(Math.random() * pool.length)].id });
  },
  undo() { state.actions.pop(); startTurnTimer(); },
  resetBanPick() { resetGame(); },

  // 게임 승리 → 기록 저장, 점수 +1, 2선승 전이면 다음 게임으로
  gameWin({ side }) {
    if (side !== 'p1' && side !== 'p2') throw new Error('side 필요');
    if (matchWinner()) throw new Error('경기가 이미 끝났습니다.');
    state.history.push({ game: state.game, winner: side, first: state.firstSide, actions: state.actions, carried: [...state.carriedBans] });
    state[side].score = (state[side].score || 0) + 1;
    if (state.rules.bansCarry) state.actions.filter(a => a.type === 'ban').forEach(a => state.carriedBans.push(a.char));
    if (!matchWinner()) {
      state.game++;
      state.firstSide = nextFirst(side);
      resetGame();
    } else {
      state.actions = []; state.timer.endsAt = null;
      const m = state.matches.find(x => x.id === state.currentMatchId);
      if (m) { m.done = true; m.result = snapshotResult(); }
    }
  },
  // 마지막 게임 결과 취소 (밴 기록 복구)
  undoGame() {
    const h = state.history.pop();
    if (!h) throw new Error('취소할 게임 결과가 없습니다.');
    state[h.winner].score = Math.max(0, state[h.winner].score - 1);
    state.game = h.game; state.firstSide = h.first; state.carriedBans = h.carried || [];
    applySequence();
    state.actions = h.actions; startTurnTimer();
    const m = state.matches.find(x => x.id === state.currentMatchId);
    if (m) { m.done = false; delete m.result; }
  },
  resetMatch() {
    { const m = state.matches.find(x => x.id === state.currentMatchId); if (m) { m.done = false; delete m.result; } }
    state.p1.score = 0; state.p2.score = 0; state.game = 1; state.history = []; state.firstSide = 'p1'; state.carriedBans = [];
    resetGame();
  },
  setFirst({ side }) {
    if (state.actions.length) throw new Error('밴이 진행 중일 때는 선밴을 바꿀 수 없습니다. (밴 초기화 후 변경)');
    state.firstSide = side === 'p2' ? 'p2' : 'p1'; applySequence();
  },
  setFormat({ bestOf, firstRule }) {
    if (bestOf) state.bestOf = Math.max(1, Number(bestOf) | 1);
    if (firstRule && FIRST_RULES[firstRule]) state.firstRule = firstRule;
  },
  clearCarried() { state.carriedBans = []; },
  setInfo({ tournament, round, p1, p2 }) {
    if (tournament !== undefined) state.tournament = tournament;
    if (round !== undefined) state.round = round;
    if (p1) state.p1 = { ...state.p1, ...p1 };
    if (p2) state.p2 = { ...state.p2, ...p2 };
  },
  score({ side, delta }) { state[side].score = Math.max(0, (state[side].score || 0) + delta); },
  swap() {
    [state.p1, state.p2] = [state.p2, state.p1];
    // 선수 링크(비밀키)도 사람을 따라가도록 함께 교환 → 선수는 링크를 다시 받지 않아도 자기 자리를 계속 조작
    state.keys = { p1: state.keys.p2, p2: state.keys.p1 };
    const sw = a => ({ ...a, side: flip(a.side) });
    state.actions = state.actions.map(sw);
    state.firstSide = flip(state.firstSide);
    state.history = state.history.map(h => ({ ...h, winner: flip(h.winner), first: flip(h.first), actions: h.actions.map(sw) }));
    applySequence();
  },
  setSequence({ text }) {
    const seq = parseSeq(text);
    if (!seq.length) throw new Error('순서가 비어 있습니다.');
    state.baseSequence = seq; state.sequenceText = seqToString(seq);
    resetGame();
  },
  setRules(r) { state.rules = { ...state.rules, ...r }; },
  setScoreboard({ skin, showRound, anim }) {
    if (anim !== undefined) {
      if (!['slide', 'drop', 'none'].includes(anim)) throw new Error('알 수 없는 애니메이션: ' + anim);
      state.scoreboard.anim = anim;
    }
    if (skin !== undefined) {
      skin = String(skin);
      if (skin !== 'default' && !listSkins().some(k => k.id === skin)) throw new Error('스킨 폴더를 찾을 수 없습니다: ' + skin);
      state.scoreboard.skin = skin;
    }
    if (showRound !== undefined) state.scoreboard.showRound = !!showRound;
  },
  // 운영자 화면 [▶ 미리보기]: 점수판 등장 애니메이션을 한 번 다시 재생
  scoreboardReplay() { state.scoreboard.replay = (state.scoreboard.replay || 0) + 1; },
  setTimer({ duration }) { state.timer.duration = Math.max(0, Number(duration) || 0); },
  timerStart() { startTurnTimer(); },
  timerStop() {
    if (state.timer.endsAt) state.timer.remaining = Math.max(0, state.timer.endsAt - Date.now());
    state.timer.endsAt = null;
  },
  timerResume() {
    if (state.timer.remaining != null) { state.timer.endsAt = Date.now() + state.timer.remaining; state.timer.remaining = null; }
  },
  setHidden({ hidden }) { state.hidden = Array.isArray(hidden) ? hidden : []; },
  importBracket({ matches, participants, replace }) {
    if (replace) { state.matches = []; state.participants = []; }
    (participants || []).forEach(p => { if (p && !state.participants.includes(p)) state.participants.push(p); });
    let n = state.matches.length, added = 0;
    (matches || []).forEach(m => {
      if (m.tonamelId && state.matches.some(x => x.tonamelId === m.tonamelId)) return;   // 이미 가져온 Tonamel 경기
      added++;
      state.matches.push({ id: 'm' + Date.now().toString(36) + (n++), round: m.round || '', p1: m.p1 || 'TBD', p2: m.p2 || 'TBD', done: false, ...(m.tonamelId ? { tonamelId: m.tonamelId } : {}) });
      [m.p1, m.p2].forEach(p => { if (p && p !== 'TBD' && !state.participants.includes(p)) state.participants.push(p); });
    });
    return added;
  },
  addMatch({ round, p1, p2 }) { handlers.importBracket({ matches: [{ round, p1, p2 }] }); },
  removeMatch({ id }) {
    const m = state.matches.find(x => x.id === id);
    if (m && m.discord && m.discord.channelId) state.discordTrash.push(m.discord.channelId);
    state.matches = state.matches.filter(x => x.id !== id);
  },
  loadMatch({ id }) {
    const m = state.matches.find(x => x.id === id);
    if (!m) throw new Error('대진을 찾을 수 없습니다.');
    applyMatch(m);
    if (m.deploy) {
      // 디스코드로 배포된 경기: 이전 경기 선수의 링크로 조작하지 못하게 선수 링크를 새로 발급하고 채널에 알림
      state.keys = newKeys();
      for (const c of [...clients]) if (c._player) { c.end(); clients.delete(c); }
      m.discord = m.discord || {};
      m.discord.keysSig = keySig();
      const ids = [idOf(m.p1), idOf(m.p2)].filter(Boolean);
      if (m.discord.channelId) bot.notify(m.discord.channelId, `${ids.map(x => `<@${x}>`).join(' ')} 📺 **지금 이 경기를 시작합니다!** 위의 **🔗 내 밴/픽 링크 받기** 버튼을 눌러 링크를 받으세요.`, ids);
      else m.discord.notifyLive = true;   // 채널이 만들어지면 안내 카드에 포함
    }
  },
  // 디스코드 배포 (운영자가 버튼을 눌렀을 때만 채널 생성)
  deployMatch({ id }) {
    const m = state.matches.find(x => x.id === id); if (!m) throw new Error('대진을 찾을 수 없습니다.');
    if (!m.p1 || !m.p2 || m.p1 === 'TBD' || m.p2 === 'TBD') throw new Error('선수가 정해지지 않은 경기는 배포할 수 없습니다.');
    m.deploy = true; m.discord = {};
    if (m.id === state.currentMatchId) {
      // 이미 무대에 올라간 경기를 배포: 이전에 나간 링크를 막기 위해 새로 발급
      state.keys = newKeys();
      for (const c of [...clients]) if (c._player) { c.end(); clients.delete(c); }
      m.discord.keysSig = keySig();
    }
  },
  undeployMatch({ id }) {
    const m = state.matches.find(x => x.id === id); if (!m) return;
    if (m.discord && m.discord.channelId) state.discordTrash.push(m.discord.channelId);
    m.deploy = false; m.discord = {};
  },
  discordRecreate({ id }) {
    const m = state.matches.find(x => x.id === id); if (!m) return;
    if (m.discord && m.discord.channelId) state.discordTrash.push(m.discord.channelId);
    m.deploy = true; m.discord = {};
  },
  markDone({ id, done }) { const m = state.matches.find(x => x.id === id); if (m) m.done = !!done; },
  factoryReset() { const keep = { matches: state.matches, participants: state.participants, keys: state.keys }; state = { ...defaultState(), ...keep }; },
  rotateKeys() { state.keys = newKeys(); },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.gif': 'image/gif', '.woff2': 'font/woff2' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}

// ---------- 보안 ----------
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
// 터널/프록시가 붙이는 헤더 — 이게 있으면 같은 PC에서 온 것처럼 보여도 외부 요청
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'cdn-loop', 'true-client-ip'];
const hostName = req => String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
function lanIPs() {
  return Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
}
// 운영자 = 방송 PC 자신 (루프백 + 프록시 헤더 없음 + Host가 localhost)
//  → 터널을 통한 요청은 루프백으로 들어와도 운영자로 취급하지 않음
//  → Host 검사로 DNS 리바인딩 공격도 차단
function isAdmin(req) {
  return LOOPBACK.includes(req.socket.remoteAddress)
    && !PROXY_HEADERS.some(h => req.headers[h] !== undefined)
    && LOCAL_HOSTS.includes(hostName(req));
}
function clientIP(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}
// 다른 사이트에서 보낸 요청(CSRF) 차단
function sameOrigin(req) {
  if (req.headers['x-bp'] !== '1') return false;
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
const keyEq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// 디스코드용 링크 서명: 두 키의 앞부분을 정렬해서 합침 (좌우 교체로는 바뀌지 않고, 재발급하면 바뀜)
const keySig = () => [state.keys.p1.slice(0, 6), state.keys.p2.slice(0, 6)].sort().join('');
const sideOfKey = k => keyEq(k, state.keys.p1) ? 'p1' : keyEq(k, state.keys.p2) ? 'p2' : null;

// 잘못된 키 대입 시도 제한 (IP당 10분에 20회)
const badTries = new Map();
function limited(req) {
  const ip = clientIP(req), now = Date.now(), r = badTries.get(ip);
  return r && r.until > now && r.n >= 20;
}
function failKey(req) {
  const ip = clientIP(req), now = Date.now();
  const r = badTries.get(ip) && badTries.get(ip).until > now ? badTries.get(ip) : { n: 0, until: now + 600000 };
  r.n++; badTries.set(ip, r);
}

// 외부(선수)에게 허용되는 경로. /events, /api/state 는 키가 있어야 함
const REMOTE_OK = new Set(['/player.html', '/common.js', '/style-panel.css', '/events', '/api/state', '/api/poll', '/api/action', '/favicon.ico']);

// ---------- 경기 중 점수판 스킨 (ADR-0007) ----------
// public/skins/<폴더>/ 에 아래 PNG를 넣으면 스킨으로 인식. 권장 크기(px, 1920×1080 화면 기준)는 대략 맞추면 됨 (칸 크기에 맞춰 늘이거나 줄여서 표시)
const SKIN_FILES = {
  'BoxTeam1p.png': { w: 478, h: 48, label: '왼쪽 선수 이름 칸', need: true },
  'BoxTeam2p.png': { w: 478, h: 48, label: '오른쪽 선수 이름 칸', need: true },
  'BoxScore1p.png': { w: 170, h: 70, label: '왼쪽 점수 칸', need: true },
  'BoxScore2p.png': { w: 170, h: 70, label: '오른쪽 점수 칸', need: true },
  'BoxStage.png': { w: 528, h: 70, label: '가운데 대회 이름 칸', need: true },
  'mask-rounds.png': { w: 1920, h: 80, label: '라운드 표시 가림 방지 마스크 (선택)', need: false },
};
const SKINS_DIR = path.join(PUBLIC, 'skins');
function pngSize(file) {
  try {
    const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(24); fs.readSync(fd, b, 0, 24, 0); fs.closeSync(fd);
    if (b.toString('latin1', 1, 4) !== 'PNG') return null;
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  } catch { return null; }
}
function listSkins() {
  let dirs = [];
  try { dirs = fs.readdirSync(SKINS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch {}
  return dirs.sort().map(id => {
    const dir = path.join(SKINS_DIR, id);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'skin.json'), 'utf8')); } catch {}
    const files = Object.entries(SKIN_FILES).map(([f, g]) => {
      const size = fs.existsSync(path.join(dir, f)) ? pngSize(path.join(dir, f)) : null;
      const off = size && (Math.abs(size.w / g.w - 1) > 0.25 || Math.abs(size.h / g.h - 1) > 0.25);
      return { file: f, label: g.label, need: g.need, guide: `${g.w}×${g.h}`, size: size ? `${size.w}×${size.h}` : null, off: !!off };
    });
    return { id, name: String(meta.name || id).slice(0, 40), files, ok: files.filter(x => x.need).every(x => x.size) };
  });
}

function json(res, code, obj) { res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }

// ---------- Cloudflare 터널 (온라인 모드) — 임시 주소/고정 주소는 .env의 TUNNEL_MODE로 선택 ----------
const tunnelCtl = createTunnel({ root: ROOT, port: PORT, logLine, onChange: () => broadcastLinks(), onUrlChanged: () => onTunnelUrlChanged() });
const tunnel = tunnelCtl.state;
// 다시 연결되어 주소가 바뀐 경우: 진행 중인 방송 경기의 디스코드 채널에 새 링크를 받으라고 알림
function onTunnelUrlChanged() {
  console.log('  ⚠ 온라인 주소가 바뀌었습니다. 이전 선수 링크는 더 이상 열리지 않습니다. 새 링크를 다시 보내 주세요.');
  const m = state.matches.find(x => x.id === state.currentMatchId);
  if (m && m.deploy && m.discord && m.discord.channelId && !matchWinner()) {
    const ids = [idOf(state.p1.name), idOf(state.p2.name)].filter(Boolean);
    bot.notify(m.discord.channelId, `${ids.map(x => `<@${x}>`).join(' ')} 🔌 **서버 연결이 다시 이어지면서 링크 주소가 바뀌었습니다.** 위의 **🔗 내 밴/픽 링크 받기** 버튼을 다시 눌러 새 링크로 접속해 주세요. (진행 상황은 그대로입니다)`, ids);
  }
}
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(sig => process.on(sig, () => { tunnelCtl.stop(); process.exit(0); }));
// 운영자 화면에 링크 갱신 알림 (상태 rev만 올려서 재요청 유도)
function broadcastLinks() { broadcast(); }

function playerLinks(base) {
  return { p1: `${base}/player.html?side=p1&key=${state.keys.p1}`, p2: `${base}/player.html?side=p2&key=${state.keys.p2}` };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  const local = isAdmin(req);
  if (!local) {
    // LAN 모드가 아니고 온라인 모드도 아니면 외부 접속 자체를 거부
    const viaTunnel = PROXY_HEADERS.some(h => req.headers[h] !== undefined);
    if (!(LAN || (ONLINE && viaTunnel))) { res.writeHead(403); return res.end('Forbidden'); }
    if (!REMOTE_OK.has(url.pathname) && !url.pathname.startsWith('/char/')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('운영자 화면은 방송 PC에서만 열 수 있습니다.');
    }
    if (url.pathname === '/events' || url.pathname === '/api/state' || url.pathname === '/api/poll') {
      if (limited(req)) return json(res, 429, { ok: false, error: '잠시 후 다시 시도하세요.' });
      if (!sideOfKey(url.searchParams.get('key') || '')) { failKey(req); return json(res, 403, { ok: false, error: '유효하지 않은 선수 링크입니다.' }); }
    }
  }

  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 2000\ndata: ${JSON.stringify(publicState())}\n\n`);
    res._player = !local;
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  // 선수 화면: 주소의 side 값 대신 비밀키로 판단한 '지금 내 자리'를 함께 보냄 (좌우 교체 대응)
  const pkey = url.searchParams.get('key') || '';
  const withSide = body => { const sd = pkey && sideOfKey(pkey); return sd ? body.slice(0, -1) + `,"mySide":"${sd}"}` : body; };
  if (url.pathname === '/api/state') { res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); return res.end(withSide(JSON.stringify(publicState()))); }
  // 롱폴링: rev가 바뀌면 즉시, 아니면 최대 25초 기다렸다가 현재 상태를 응답
  //  (Cloudflare Quick Tunnel 등 SSE 스트리밍을 지원하지 않는 환경에서도 동작)
  if (url.pathname === '/api/poll') {
    const send = body => { if (res.writableEnded) return; pollers.delete(waiter); clearTimeout(t); res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); res.end(withSide(body)); };
    const waiter = body => send(body);
    if (Number(url.searchParams.get('rev')) !== state.rev) return send(JSON.stringify(publicState()));
    const t = setTimeout(() => send(JSON.stringify(publicState())), 25000);
    pollers.add(waiter);
    req.on('close', () => { pollers.delete(waiter); clearTimeout(t); });
    return;
  }
  // 운영자 전용: 점수판 스킨 목록 (public/skins)
  if (url.pathname === '/api/skins') {
    if (!local) return json(res, 403, { ok: false });
    return json(res, 200, { ok: true, skins: listSkins() });
  }
  // 운영자 전용: 선수 링크 (비밀키 포함)
  if (url.pathname === '/api/links') {
    if (!local || !sameOrigin(req)) return json(res, 403, { ok: false });
    const lan = LAN ? lanIPs().map(ip => ({ label: `같은 와이파이 (${ip})`, ...playerLinks(`http://${ip}:${PORT}`) })) : [];
    const online = tunnel.url ? [{ label: `인터넷 ${tunnel.mode === 'named' ? '고정 주소' : '임시 주소'} (${tunnel.url.replace(/^https?:\/\//, '')})`, ...playerLinks(tunnel.url) }] : [];
    return json(res, 200, { mode: ONLINE ? 'online' : LAN ? 'lan' : 'local', tunnel, links: [...online, ...lan] });
  }
  // 운영자 전용: Tonamel에서 대진 가져오기 (대진이 확정된 경기만, 중복 제외)
  if (url.pathname === '/api/tonamel' && req.method === 'POST') {
    if (!local || !sameOrigin(req)) return json(res, 403, { ok: false, error: '운영자만 가능한 작업입니다.' });
    try {
      const { url: tUrl } = await readBody(req);
      const t = await fetchTonamel(tUrl);
      const before = state.matches.length;
      const added = handlers.importBracket({ matches: t.playable.map(m => ({ round: `${m.roundName} #${m.code}`, p1: m.p1, p2: m.p2, tonamelId: m.id })) });
      state.tonamelUrl = String(tUrl).trim();
      broadcast();
      return json(res, 200, { ok: true, title: t.title, added, existing: t.playable.length - added, counts: t.counts, total: state.matches.length - before });
    } catch (e) {
      const msg = /fetch failed|ENOTFOUND|ECONN|ETIMEDOUT/i.test(String(e.cause && e.cause.code || e.message)) ? 'Tonamel에 연결할 수 없습니다. 인터넷 연결을 확인하세요.' : e.message;
      return json(res, 400, { ok: false, error: msg });
    }
  }
  // ---------- 디스코드 (운영자 전용) ----------
  if (url.pathname.startsWith('/api/discord')) {
    if (!local || !sameOrigin(req)) return json(res, 403, { ok: false, error: '운영자만 가능한 작업입니다.' });
    try {
      if (url.pathname === '/api/discord' && req.method === 'GET') return json(res, 200, discordView());
      const body = await readBody(req);
      if (url.pathname === '/api/discord/config') { bot.setConfig(body); return json(res, 200, { ok: true }); }
      if (url.pathname === '/api/discord/recheck') {
        const problems = await bot.recheck();
        state.matches.forEach(m => { if (m.discord && m.discord.error) m.discord.error = null; });
        broadcast(); return json(res, 200, { ok: true, problems });
      }
      if (url.pathname === '/api/discord/roster') {
        const rows = String(body.text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
          const i = l.includes('\t') ? l.lastIndexOf('\t') : l.lastIndexOf(',');
          return i < 0 ? null : { name: l.slice(0, i).trim().replace(/^"|"$/g, ''), value: l.slice(i + 1).trim().replace(/^"|"$/g, '') };
        }).filter(x => x && x.name && !/^(엔트리|entry|이름|name)/i.test(x.name));
        if (!rows.length) throw new Error('"엔트리 네임, 디스코드" 형식의 줄을 찾지 못했습니다.');
        const list = body.replace ? [] : state.roster.slice();
        let good = 0;
        for (const row of rows) {
          const r = await bot.resolve(row.value); if (r.id) good++;
          const ent = { name: row.name, value: row.value, id: r.id, label: r.label || '', note: r.note || '' };
          const k = normName(row.name), at = list.findIndex(x => normName(x.name) === k);
          if (at >= 0) list[at] = ent; else list.push(ent);
        }
        state.roster = list; broadcast();
        return json(res, 200, { ok: true, total: rows.length, linked: good });
      }
      return json(res, 404, { ok: false });
    } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  }
  if (url.pathname === '/api/action' && req.method === 'POST') {
    try {
      if (limited(req)) return json(res, 429, { ok: false, error: '잠시 후 다시 시도하세요.' });
      const { type, key, ...payload } = await readBody(req);
      if (type === 'select' && key !== undefined) {
        // 선수 입력: 키로 사이드를 확인 (URL의 side 값은 믿지 않음)
        const side = sideOfKey(String(key));
        if (!side) { failKey(req); return json(res, 403, { ok: false, error: '유효하지 않은 선수 링크입니다. 운영자에게 새 링크를 받으세요.' }); }
        handlers.select({ char: payload.char, side });
        logLine(`선수 ${side.toUpperCase()} 선택: ${payload.char}`);
      } else {
        // 운영 조작: 방송 PC + 같은 출처(CSRF 방지)일 때만. 선수 입력은 비밀키로 인증하므로 출처 검사 불필요
        if (!local) return json(res, 403, { ok: false, error: '운영자만 가능한 작업입니다.' });
        if (!sameOrigin(req)) return json(res, 403, { ok: false, error: '허용되지 않은 요청' });
        if (!handlers[type]) throw new Error('알 수 없는 액션: ' + type);
        handlers[type](payload);
        if (type !== 'setTimer') logLine(`운영 조작: ${type}${payload.side ? ' ' + payload.side : ''}${payload.char ? ' ' + payload.char : ''}`);
        // 링크 재발급 시 기존 선수 연결 끊기
        if (type === 'rotateKeys') for (const c of [...clients]) if (c._player) { c.end(); clients.delete(c); }
      }
      broadcast();
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message });
    }
  }

  // 캐릭터 이미지: /char/<id> → img/characters/<id>.(webp|png|jpg|jpeg|gif)
  if (url.pathname.startsWith('/char/')) {
    // 대소문자·띄어쓰기·밑줄 무시 (예: "Devil Jin.webp", "Devil_Jin.PNG" → devil-jin)
    const norm = n => n.toLowerCase().replace(/[\s_]+/g, '-');
    const id = norm(decodeURIComponent(url.pathname.slice(6))).replace(/[^a-z0-9.-]/g, '');
    const dir = path.join(PUBLIC, 'img', 'characters');
    const names = new Set([id, ...(CHAR_ALIASES[id] || [])]);
    const exts = ['.webp', '.png', '.jpg', '.jpeg', '.gif'];
    let file = null;
    try {
      const files = fs.readdirSync(dir);
      for (const e of exts) { file = files.find(f => { const x = path.extname(f).toLowerCase(); return x === e && names.has(norm(path.basename(f, path.extname(f)))); }); if (file) break; }
    } catch {}
    if (!id || !file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()], 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(dir, file)).pipe(res);
  }

  // static
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/control.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

// ---------------- 디스코드 봇 (방송 경기: 운영자가 "배포"를 누른 경기만 채널 생성) ----------------
const normName = n => String(n || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
function idOf(name) { const k = normName(name); const e = state.roster.find(x => normName(x.name) === k && x.id); return e ? e.id : null; }
const nameOfChar = id => (loadChars().find(c => c.id === id) || {}).name || id;
function snapshotResult() {
  const w = matchWinner();
  return { p1: state.p1.name, p2: state.p2.name, score: { p1: state.p1.score, p2: state.p2.score }, winner: w, history: JSON.parse(JSON.stringify(state.history)) };
}
function matchInfo(m) {
  const live = m.id === state.currentMatchId;
  const src = live ? { p1: state.p1.name, p2: state.p2.name, score: { p1: state.p1.score, p2: state.p2.score }, winner: matchWinner(), history: state.history } : (m.result || null);
  const toks = state.sequenceText.split(' ');
  const totalBans = toks.filter(t => /B$/.test(t)).length, eachBans = toks.filter(t => t === '1B').length;
  const bo = state.bestOf === 1 ? '단판' : `${state.bestOf}판 ${winsNeeded()}선승`;
  const rulesText = `${bo} · 게임당 밴 ${totalBans}회 (번갈아 ${eachBans}회씩)${state.rules.bansCarry ? ' · 이전 게임 밴 누적' : ''}`;
  const H = src ? src.history : [];
  const banList = (h, side) => h.actions.filter(x => x.side === side && x.type === 'ban').map(x => nameOfChar(x.char)).join(', ') || '-';
  let a = 0, b = 0;
  const history = H.map(h => { if (h.winner === 'p1') a++; else b++; return { game: h.game, winnerName: src[h.winner], scoreText: `${src.p1} ${a} : ${b} ${src.p2}`, bansText: `${src.p1} 밴: ${banList(h, 'p1')} / ${src.p2} 밴: ${banList(h, 'p2')}` }; });
  return {
    code: (String(m.round).match(/#(\S+)/) || [])[1] || '', round: m.round || '경기', tournament: state.tournament, rulesText, history,
    keysSig: live ? keySig() : ((m.discord && m.discord.keysSig) || ''),
    scoreText: src ? `${src.score.p1} : ${src.score.p2}` : '0 : 0',
    winnerName: src && src.winner ? src[src.winner] : null, reset: false,
    summaryText: H.map(h => `G${h.game} (승: ${src[h.winner]}) — ${src.p1} 밴: ${banList(h, 'p1')} / ${src.p2} 밴: ${banList(h, 'p2')}`).join('\n'),
  };
}
function publicBaseUrl() { if (tunnel.url) return tunnel.url; if (LAN) { const ip = lanIPs()[0]; if (ip) return `http://${ip}:${PORT}`; } return null; }
function linkReply(matchId, uid, isStaff) {
  const m = state.matches.find(x => x.id === matchId);
  if (!m) return '이 경기는 목록에서 삭제되었습니다.';
  const isPlayer = idOf(m.p1) === uid || idOf(m.p2) === uid;
  if (!isPlayer) return isStaff ? '운영진: 방송 경기는 관전 링크가 없습니다. 방송 화면(OBS)에서 확인해 주세요.' : '이 경기의 선수만 링크를 받을 수 있습니다.';
  if (m.id !== state.currentMatchId) return m.result ? '이 경기는 이미 끝났습니다. 수고하셨습니다!' : '⏳ 아직 이 경기가 시작되지 않았습니다. 운영자가 경기를 시작하면 이 채널에 알림이 오니, 그때 버튼을 다시 눌러 주세요.';
  // 현재 무대 경기: 운영자가 좌우를 바꿨을 수 있으므로 지금 화면 기준으로 사이드 판단
  const side = idOf(state.p1.name) === uid ? 'p1' : idOf(state.p2.name) === uid ? 'p2' : null;
  if (!side) return '선수 정보를 확인할 수 없습니다. 운영진에게 문의해 주세요.';
  const base = publicBaseUrl();
  if (!base) return '⚠ 지금은 밴/픽 서버가 온라인 모드가 아니어서 링크를 드릴 수 없습니다. 운영진에게 알려 주세요.';
  return `**${m.round}** ${m.p1} vs ${m.p2} (방송 경기)\n당신은 **${side.toUpperCase()} (${state[side].name})** 입니다.\n🔗 ${base}/player.html?side=${side}&key=${state.keys[side]}\n\n이 링크는 **본인 전용**이며 이 경기 동안만 쓸 수 있습니다. 다른 사람에게 공유하지 마세요.`;
}
function discordView() {
  const st = bot.status();
  return { ...st, config: bot.publicConfig(), roster: state.roster,
    unmatched: [...new Set(state.matches.filter(m => m.deploy && !(m.discord && m.discord.deleted)).flatMap(m => [m.p1, m.p2]).filter(n => n && n !== 'TBD' && !idOf(n)))],
    matches: Object.fromEntries(state.matches.map(m => {
      const dc = m.discord || {}, miss = [m.p1, m.p2].filter(n => !idOf(n));
      const v = !m.deploy ? { state: 'off', text: '미배포' } : dc.error ? { state: 'error', text: dc.error } : dc.lost ? { state: 'lost', text: '채널이 없어짐' } : dc.deleted ? { state: 'deleted', text: '삭제됨' }
        : dc.deleteAt ? { state: 'scheduled', text: '삭제 예정 ' + new Date(dc.deleteAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) }
        : dc.channelId ? (miss.length ? { state: 'missing', text: '미연결: ' + miss.join(', ') } : { state: 'ok', text: '배포됨' }) : { state: 'none', text: '채널 만드는 중' };
      return [m.id, v];
    })) };
}
const bot = createBot({
  root: ROOT, state: () => state, rooms: () => state.matches.filter(m => m.deploy),
  save, changed: () => {}, idOf, info: matchInfo, linkReply,
  introContent: m => (m.discord && m.discord.notifyLive) || m.id === state.currentMatchId
    ? '📺 **방송 경기 채널입니다. 지금 이 경기가 진행 중입니다!** 아래 버튼으로 본인 전용 밴/픽 링크를 받으세요.'
    : '📺 **방송 경기 채널이 열렸습니다.** 경기가 시작되면 이 채널로 알려 드립니다.',
  introSteps: () => '1. 운영자가 경기를 시작하면 이 채널에 알림이 옵니다\n2. 알림이 오면 아래 버튼으로 본인 전용 링크를 받습니다 (본인에게만 보입니다)\n3. 자기 차례에 밴할 캐릭터를 골라 확정합니다\n4. 게임 결과는 운영자가 입력합니다',
});

server.on('error', e => { console.error('  ✖ 서버를 시작할 수 없습니다:', e.message); if (e.code === 'EADDRINUSE') console.error('  ✖ ' + PORT + '번 포트를 이미 쓰고 있습니다. 서버 창이 이미 켜져 있는지 확인하세요.'); setTimeout(() => process.exit(1), 300); });
server.listen(PORT, HOST, () => {
  const mode = ONLINE ? '온라인 모드 (인터넷의 선수 접속 허용)' : LAN ? '선수 태블릿 허용 모드' : '이 PC 전용 모드';
  console.log(`\n  Tekken 8 Ban/Pick 서버 실행 중  [${mode}]`);
  console.log(`  ▸ 운영자 컨트롤   http://localhost:${PORT}/control.html`);
  console.log(`  ▸ OBS 오버레이    http://localhost:${PORT}/overlay.html   (브라우저 소스 1920x1080)`);
  console.log(`  ▸ 로그 파일       logs 폴더 (문제가 생기면 이 파일을 확인)`);
  console.log('  ※ 이 검은 창 안을 마우스로 클릭하지 마세요 (클릭하면 서버가 멈출 수 있음 → Enter 키로 풀기)');
  bot.start();
  if (ENV_LOADED) console.log('  ▸ 설정 파일 .env 를 읽었습니다');
  if (ONLINE) tunnelCtl.start();
  else console.log(LAN ? '  ▸ 선수용 링크는 운영자 컨트롤 화면에 표시됩니다\n' : '  ▸ 선수가 원격으로 접속하려면 start-online.bat 으로 실행하세요\n');
});
