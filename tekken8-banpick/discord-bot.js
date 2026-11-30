// 디스코드 봇 — 비방송 경기 방마다 텍스트 채널을 만들고, 선수에게 본인 전용 링크를 버튼으로 전달
// 의존성 없음 (Node 22+ 내장 fetch / WebSocket 사용)
const fs = require('fs');
const path = require('path');

const API = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10';
const GATEWAY = process.env.DISCORD_GATEWAY || 'wss://gateway.discord.gg/?v=10&encoding=json';
const PERM = { VIEW: 1n << 10n, SEND: 1n << 11n, EMBED: 1n << 14n, HISTORY: 1n << 16n, MANAGE_CH: 1n << 4n, MANAGE_ROLES: 1n << 28n, ADMIN: 1n << 3n };
const PERM_KO = { VIEW: '채널 보기', SEND: '메시지 보내기', EMBED: '링크 첨부', HISTORY: '메시지 기록 보기', MANAGE_CH: '채널 관리', MANAGE_ROLES: '권한 관리' };
// 디스코드 오류 코드 → 원인 안내
const ERR_KO = {
  50001: '봇이 이 카테고리/채널에 접근할 수 없습니다 (카테고리 권한에서 봇 역할에 "채널 보기" 허용 필요)',
  50013: '봇 권한이 부족합니다 (봇 역할 또는 카테고리 권한에서 "채널 관리"·"권한 관리" 허용 필요)',
  10003: '채널을 찾을 수 없습니다',
  10004: '서버를 찾을 수 없습니다 (서버 ID 확인)',
  10011: '역할을 찾을 수 없습니다 (운영진 역할 ID 확인)',
  10013: '사용자를 찾을 수 없습니다',
  50035: '입력 값 오류',
};
// 50035 상세 오류를 한 줄로 ("parent_id: ..." 등)
function formErrors(obj, pre = '') {
  if (!obj || typeof obj !== 'object') return [];
  if (Array.isArray(obj._errors)) return obj._errors.map(e => `${pre || '값'}: ${e.message}`);
  return Object.entries(obj).flatMap(([k, v]) => formErrors(v, pre ? pre + '.' + k : k));
}
const bits = (...p) => p.reduce((a, b) => a | b, 0n).toString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isId = v => /^\d{15,21}$/.test(String(v || ''));

function createBot(ctx) {
  const CONFIG_FILE = path.join(ctx.root, 'discord-config.json');
  let cfg = { enabled: true, guildId: '', categoryId: '', resultsChannelId: '', staffRoleId: '', deleteAfterMin: 30, token: '' };
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch {}
  const token = () => process.env.DISCORD_BOT_TOKEN || cfg.token || '';

  const st = { status: 'off', message: '', botUser: null };
  let ws = null, hb = null, seq = null, sessionId = null, resumeUrl = null, acked = true, stopped = false, retry = 0;

  // ---------------- REST ----------------
  async function api(method, p, body) {
    for (let i = 0; i < 6; i++) {
      const r = await fetch(API + p, {
        method,
        headers: { Authorization: 'Bot ' + token(), 'content-type': 'application/json', 'user-agent': 'DiscordBot (tekken8-banpick, 1.0)' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.status === 429) { const j = await r.json().catch(() => ({})); await sleep(((j.retry_after || 1) * 1000) + 150); continue; }
      if (r.status === 204) return null;
      const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch {}
      if (!r.ok) {
        const code = j && j.code, detail = j && j.errors ? formErrors(j.errors).join(', ') : '';
        const ko = ERR_KO[code];
        const e = new Error(`${ko || '디스코드 오류'}${detail ? ' — ' + detail : ''} [${r.status}${code ? '/' + code : ''}: ${(j && j.message) || method + ' ' + p}]`);
        e.status = r.status; e.code = code; e.where = method + ' ' + p.replace(/\d{15,21}/g, '…'); throw e;
      }
      return j;
    }
    throw new Error('디스코드 요청 제한에 계속 걸리고 있습니다. 잠시 후 다시 시도하세요.');
  }

  // ---------------- Gateway ----------------
  function missing() {
    const m = [];
    if (!token()) m.push('봇 토큰');
    ['guildId:서버 ID', 'categoryId:카테고리 ID', 'resultsChannelId:결과 채널 ID', 'staffRoleId:운영진 역할 ID'].forEach(x => { const [k, n] = x.split(':'); if (!isId(cfg[k])) m.push(n); });
    return m;
  }
  function start() {
    stopped = false;
    const m = missing();
    if (!cfg.enabled) { st.status = 'off'; st.message = '꺼져 있음'; ctx.changed(); return; }
    if (m.length) { st.status = 'off'; st.message = '설정 필요: ' + m.join(', '); ctx.changed(); return; }
    if (typeof WebSocket === 'undefined') { st.status = 'error'; st.message = 'Node.js 22 이상이 필요합니다.'; ctx.changed(); return; }
    connect(false);
  }
  function stop() {
    stopped = true; clearInterval(hb); hb = null;
    try { ws && ws.close(1000); } catch {}
    ws = null; sessionId = null; seq = null;
  }
  function send(op, d) { try { ws && ws.readyState === 1 && ws.send(JSON.stringify({ op, d })); } catch {} }
  function connect(resume) {
    st.status = 'connecting'; st.message = '디스코드에 연결하는 중...'; ctx.changed();
    const url = resume && resumeUrl ? resumeUrl + '/?v=10&encoding=json' : GATEWAY;
    const sock = new WebSocket(url); ws = sock;
    sock.onmessage = ev => {
      let p; try { p = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
      if (p.s != null) seq = p.s;
      if (p.op === 10) {
        clearInterval(hb); acked = true;
        hb = setInterval(() => { if (!acked) { try { sock.close(4009); } catch {} return; } acked = false; send(1, seq); }, p.d.heartbeat_interval);
        if (resume && sessionId) send(6, { token: token(), session_id: sessionId, seq });
        else send(2, { token: token(), intents: 1, properties: { os: process.platform, browser: 'tekken8-banpick', device: 'tekken8-banpick' } });
      } else if (p.op === 11) acked = true;
      else if (p.op === 1) send(1, seq);
      else if (p.op === 7) { try { sock.close(4000); } catch {} }
      else if (p.op === 9) { if (!p.d) { sessionId = null; seq = null; } setTimeout(() => { try { sock.close(4000); } catch {} }, 1500); }
      else if (p.op === 0) dispatch(p.t, p.d);
    };
    sock.onclose = ev => {
      if (ws !== sock) return;
      clearInterval(hb); hb = null;
      if (stopped) return;
      const fatal = { 4004: '봇 토큰이 올바르지 않습니다.', 4010: '샤드 설정 오류', 4011: '샤드가 필요합니다.', 4012: 'API 버전 오류', 4013: '인텐트 설정 오류', 4014: 'Developer Portal에서 허용되지 않은 인텐트입니다.' };
      if (fatal[ev.code]) { st.status = 'error'; st.message = fatal[ev.code]; ctx.changed(); return; }
      st.status = 'connecting'; st.message = '연결이 끊어져 다시 연결하는 중...'; ctx.changed();
      const wait = Math.min(30000, 2000 * (2 ** Math.min(retry++, 4)));
      setTimeout(() => !stopped && connect(!!sessionId), wait);
    };
    sock.onerror = () => {};
  }
  async function dispatch(t, d) {
    if (t === 'READY') {
      sessionId = d.session_id; resumeUrl = d.resume_gateway_url; st.botUser = { id: d.user.id, name: d.user.username };
      retry = 0;
      // 봇이 해당 서버에 들어와 있는지 확인
      try { await api('GET', `/guilds/${cfg.guildId}`); st.status = 'ready'; st.message = ''; st.problems = await checkSetup().catch(e => ['권한 점검 실패: ' + e.message]); }
      catch (e) { st.status = 'error'; st.message = e.status === 403 || e.status === 404 ? '봇이 설정한 서버에 초대되어 있지 않거나 서버 ID가 틀렸습니다.' : e.message; }
      ctx.changed(); kick();
    } else if (t === 'RESUMED') { st.status = 'ready'; st.message = ''; retry = 0; ctx.changed(); kick(); }
    else if (t === 'INTERACTION_CREATE') onInteraction(d).catch(e => console.log('  ✖ 디스코드 버튼 처리 실패:', e.message));
  }

  // ---------------- 설정·권한 점검 ----------------
  // 봇의 실제 권한을 계산해 무엇이 빠졌는지 한국어로 알려줌
  async function checkSetup() {
    const problems = [];
    const [roles, chans, me] = await Promise.all([
      api('GET', `/guilds/${cfg.guildId}/roles`), api('GET', `/guilds/${cfg.guildId}/channels`), api('GET', `/guilds/${cfg.guildId}/members/${st.botUser.id}`),
    ]);
    const guild = await api('GET', `/guilds/${cfg.guildId}`);
    const myRoles = new Set([cfg.guildId, ...(me.roles || [])]);
    let base = 0n;
    for (const r of roles) if (myRoles.has(r.id)) base |= BigInt(r.permissions);
    const isOwner = guild.owner_id === st.botUser.id;
    const permsIn = ch => {
      if (isOwner || (base & PERM.ADMIN)) return -1n;
      let p = base; const ow = ch.permission_overwrites || [];
      const ev = ow.find(o => o.id === cfg.guildId); if (ev) { p &= ~BigInt(ev.deny); p |= BigInt(ev.allow); }
      let al = 0n, de = 0n; for (const o of ow) if (o.type === 0 && o.id !== cfg.guildId && myRoles.has(o.id)) { al |= BigInt(o.allow); de |= BigInt(o.deny); }
      p &= ~de; p |= al;
      const mo = ow.find(o => o.type === 1 && o.id === st.botUser.id); if (mo) { p &= ~BigInt(mo.deny); p |= BigInt(mo.allow); }
      return p;
    };
    const lack = (p, keys) => p === -1n ? [] : keys.filter(k => !(p & PERM[k])).map(k => PERM_KO[k]);
    const cat = chans.find(c => c.id === cfg.categoryId);
    if (!cat) problems.push('카테고리 ID에 해당하는 카테고리가 서버에 없습니다.');
    else if (cat.type !== 4) problems.push(`카테고리 ID가 카테고리가 아니라 "${cat.name}" 채널의 ID입니다.`);
    else { const l = lack(permsIn(cat), ['VIEW', 'MANAGE_CH', 'MANAGE_ROLES', 'SEND', 'EMBED', 'HISTORY']); if (l.length) problems.push(`"${cat.name}" 카테고리에서 봇에게 없는 권한: ${l.join(', ')}`); }
    const res = chans.find(c => c.id === cfg.resultsChannelId);
    if (!res) problems.push('결과 채널 ID에 해당하는 채널이 서버에 없습니다.');
    else { const l = lack(permsIn(res), ['VIEW', 'SEND', 'EMBED']); if (l.length) problems.push(`#${res.name} (결과 채널)에서 봇에게 없는 권한: ${l.join(', ')}`); }
    if (!roles.some(r => r.id === cfg.staffRoleId)) problems.push('운영진 역할 ID에 해당하는 역할이 서버에 없습니다.');
    if (problems.length) console.log('  ⚠ 디스코드 설정 문제:\n    - ' + problems.join('\n    - '));
    return problems;
  }

  // ---------------- 버튼: 본인 전용 링크 ----------------
  async function onInteraction(d) {
    if (d.type !== 3) return;
    const m = /^bp:link:([A-Za-z0-9_-]{1,40})$/.exec((d.data && d.data.custom_id) || '');
    if (!m) return;
    const uid = (d.member && d.member.user && d.member.user.id) || (d.user && d.user.id);
    const isStaff = !!(d.member && (d.member.roles || []).includes(cfg.staffRoleId));
    const content = ctx.linkReply(m[1], uid, isStaff);
    await api('POST', `/interactions/${d.id}/${d.token}/callback`, { type: 4, data: { content, flags: 64 } });
  }

  // ---------------- 명단 확인 (사용자명 → ID) ----------------
  async function resolve(value) {
    let v = String(value || '').trim().replace(/^<@!?(\d+)>$/, '$1');
    if (isId(v)) {
      if (st.status !== 'ready') return { id: v, note: '확인 보류 (봇 미연결)' };
      try { const mem = await api('GET', `/guilds/${cfg.guildId}/members/${v}`); return { id: v, label: mem.nick || mem.user.global_name || mem.user.username }; }
      catch (e) { return { id: null, note: e.status === 404 ? '서버에 없는 계정' : e.message }; }
    }
    v = v.replace(/^@/, '');
    if (!v) return { id: null, note: '디스코드 정보 없음' };
    if (st.status !== 'ready') return { id: null, note: '사용자명은 봇이 연결된 뒤 확인할 수 있습니다' };
    const list = await api('GET', `/guilds/${cfg.guildId}/members/search?query=${encodeURIComponent(v)}&limit=10`).catch(e => { throw new Error('서버 멤버 검색 실패: ' + e.message); });
    const lo = v.toLowerCase();
    const hit = (list || []).filter(x => [x.user.username, x.user.global_name, x.nick].some(n => n && n.toLowerCase() === lo));
    if (hit.length === 1) return { id: hit[0].user.id, label: hit[0].nick || hit[0].user.global_name || hit[0].user.username };
    return { id: null, note: hit.length > 1 ? '같은 이름이 여러 명 — 사용자 ID로 적어 주세요' : '서버에서 찾을 수 없음' };
  }

  // ---------------- 채널 동기화 ----------------
  let chain = Promise.resolve(), queued = false;
  function kick() {
    if (queued) return; queued = true;
    setTimeout(() => { queued = false; chain = chain.then(sync).catch(e => console.log('  ✖ 디스코드 동기화 오류:', e.message)); }, 400);
  }
  setInterval(kick, 30000).unref();   // 삭제 예약 시간 확인

  const chName = s => String(s).toLowerCase().replace(/[\s_]+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 95) || 'match';
  const mention = id => id ? `<@${id}>` : null;
  async function post(channelId, body) { return api('POST', `/channels/${channelId}/messages`, { allowed_mentions: { parse: [] }, ...body }); }

  async function sync() {
    if (st.status !== 'ready') return;
    const S = ctx.state();
    let dirty = false;
    // 삭제된 방의 채널 정리
    while (S.discordTrash && S.discordTrash.length) {
      const id = S.discordTrash[0];
      await api('DELETE', `/channels/${id}`).catch(e => { if (e.status !== 404) throw e; });
      S.discordTrash.shift(); dirty = true;
    }
    for (const r of ctx.rooms()) {
      try { if (await syncRoom(r)) dirty = true; }
      catch (e) {
        r.discord = r.discord || {};
        if (e.code === 10003) { r.discord.lost = true; r.discord.channelId = null; r.discord.error = null; }   // 채널이 디스코드에서 직접 지워짐
        else { r.discord.error = e.message; console.log(`  ✖ 디스코드 (${r.round} ${r.p1} vs ${r.p2}): ${e.message}`); }
        dirty = true;
      }
    }
    if (dirty) ctx.save();
  }

  async function syncRoom(r) {
    if (!cfg.enabled) return false;
    const d = r.discord = r.discord || {};
    if (d.deleted || d.lost) return false;
    const info = ctx.info(r);
    const want = [ctx.idOf(r.p1), ctx.idOf(r.p2)];
    let changed = false;

    // 1) 채널 생성
    if (!d.channelId) {
      const ow = [
        { id: cfg.guildId, type: 0, deny: bits(PERM.VIEW) },
        { id: cfg.staffRoleId, type: 0, allow: bits(PERM.VIEW, PERM.SEND, PERM.HISTORY) },
        ...(st.botUser ? [{ id: st.botUser.id, type: 1, allow: bits(PERM.VIEW, PERM.SEND, PERM.EMBED, PERM.HISTORY, PERM.MANAGE_CH) }] : []),
        ...want.filter(Boolean).map(id => ({ id, type: 1, allow: bits(PERM.VIEW, PERM.SEND, PERM.HISTORY) })),
      ];
      const ch = await api('POST', `/guilds/${cfg.guildId}/channels`, {
        name: chName(`${info.code || ''}-${r.p1}-vs-${r.p2}`), type: 0, parent_id: cfg.categoryId,
        topic: `${info.round} · ${r.p1} vs ${r.p2} · 밴/픽 방`, permission_overwrites: ow,
      });
      Object.assign(d, { channelId: ch.id, members: want.filter(Boolean), hist: 0, keysSig: info.keysSig, done: false, deleteAt: null, error: null });
      changed = true;
      const missingNames = [r.p1, r.p2].filter((n, i) => !want[i]);
      await post(ch.id, {
        content: `${want.filter(Boolean).map(mention).join(' ')} ` + (ctx.introContent ? ctx.introContent(r, info) : '경기 채널이 열렸습니다! 아래 버튼을 눌러 **본인 전용 밴/픽 링크**를 받으세요.'),
        allowed_mentions: { users: want.filter(Boolean) },
        embeds: [{
          title: `${info.round} · ${r.p1} vs ${r.p2}`, color: 0xf4c542,
          description: `**규칙** ${info.rulesText}\n\n` + (ctx.introSteps ? ctx.introSteps(r, info) : '1. 아래 버튼으로 링크를 받습니다 (본인에게만 보입니다)\n2. 자기 차례에 밴할 캐릭터를 골라 확정합니다\n3. 6밴이 끝나면 경기 후 승자를 입력합니다 (두 선수 중 누구든)'),
          fields: [
            { name: 'P1', value: want[0] ? `<@${want[0]}> (${r.p1})` : `${r.p1} — ⚠ 디스코드 미연결`, inline: true },
            { name: 'P2', value: want[1] ? `<@${want[1]}> (${r.p2})` : `${r.p2} — ⚠ 디스코드 미연결`, inline: true },
            ...(missingNames.length ? [{ name: '⚠ 안내', value: `${missingNames.join(', ')} 님은 디스코드 계정이 연결되지 않아 이 채널이 보이지 않습니다. 운영진이 확인 중입니다.` }] : []),
          ],
          footer: { text: info.tournament },
        }],
        components: [{ type: 1, components: [{ type: 2, style: 1, label: '🔗 내 밴/픽 링크 받기', custom_id: `bp:link:${r.id}` }] }],
      });
    }
    const cid = d.channelId;
    // 1분마다 채널이 아직 있는지 확인 (누군가 디스코드에서 직접 지운 경우)
    if (!changed && Date.now() - (d.checkedAt || 0) > (Number(process.env.DISCORD_CHECK_MS) || 60000)) {
      d.checkedAt = Date.now();
      await api('GET', `/channels/${cid}`);   // 없으면 10003 오류 → sync()에서 '채널이 없어짐' 처리
    }

    // 2) 선수 권한 (명단이 나중에 채워지거나 이름이 바뀐 경우)
    const now = want.filter(Boolean), had = d.members || [];
    for (const id of now.filter(x => !had.includes(x))) {
      await api('PUT', `/channels/${cid}/permissions/${id}`, { type: 1, allow: bits(PERM.VIEW, PERM.SEND, PERM.HISTORY), deny: '0' });
      await post(cid, { content: `<@${id}> 님이 이 경기 채널에 추가되었습니다. 위의 버튼으로 링크를 받으세요.`, allowed_mentions: { users: [id] } });
    }
    for (const id of had.filter(x => !now.includes(x))) await api('DELETE', `/channels/${cid}/permissions/${id}`).catch(() => {});
    if (now.join() !== had.join()) { d.members = now; changed = true; }

    // 3) 게임 결과
    const H = info.history;
    if (H.length > d.hist) {
      for (const h of H.slice(d.hist)) await post(cid, { content: `🎮 **G${h.game} 결과: ${h.winnerName} 승** (${h.scoreText})\n${h.bansText}` });
      d.hist = H.length; changed = true;
    } else if (H.length < d.hist) {
      await post(cid, { content: H.length === 0 && info.reset ? '↺ 운영자가 경기를 초기화했습니다.' : `↶ 게임 결과가 취소되었습니다. (현재 ${info.scoreText})` });
      d.hist = H.length; changed = true;
    }

    // 4) 링크 재발급
    if (d.keysSig !== info.keysSig) {
      await post(cid, { content: '🔑 선수 링크가 재발급되었습니다. 이전 링크는 더 이상 열리지 않으니 버튼을 다시 눌러 새 링크를 받으세요.' });
      d.keysSig = info.keysSig; changed = true;
    }

    // 5) 경기 종료 → 결과 채널 게시 + 삭제 예약
    if (info.winnerName && !d.done) {
      const mins = Math.max(1, Number(cfg.deleteAfterMin) || 30);
      const embed = { title: `${info.round} · ${r.p1} ${info.scoreText} ${r.p2}`, description: `🏆 **${info.winnerName} 승리**\n\n${info.summaryText}`, color: 0x2e8b57, footer: { text: info.tournament } };
      await post(cfg.resultsChannelId, { embeds: [embed] });
      await post(cid, { content: `🏁 경기가 끝났습니다. 수고하셨습니다!\n이 채널은 **${mins}분 뒤 자동으로 삭제**됩니다.`, embeds: [embed] });
      d.done = true; d.deleteAt = Date.now() + mins * 60000; changed = true;
    } else if (!info.winnerName && d.done) {
      await post(cid, { content: '⚠ 경기 결과가 수정되어 채널 자동 삭제가 취소되었습니다.' });
      await post(cfg.resultsChannelId, { content: `⚠ 결과 정정: ${info.round} ${r.p1} vs ${r.p2} — 결과가 취소되어 다시 진행합니다.` });
      d.done = false; d.deleteAt = null; changed = true;
    }

    // 6) 예약 삭제
    if (d.deleteAt && Date.now() >= d.deleteAt) {
      await api('DELETE', `/channels/${cid}`).catch(e => { if (e.status !== 404) throw e; });
      d.deleted = true; d.channelId = null; d.deleteAt = null; changed = true;
    }
    if (changed && d.error) d.error = null;
    return changed;
  }

  // ---------------- 설정 ----------------
  function setConfig(p) {
    const next = { ...cfg };
    for (const k of ['guildId', 'categoryId', 'resultsChannelId', 'staffRoleId']) if (p[k] !== undefined) {
      const v = String(p[k]).trim(); if (v && !isId(v)) throw new Error(`ID 형식이 아닙니다: ${v}`); next[k] = v;
    }
    if (p.deleteAfterMin !== undefined) next.deleteAfterMin = Math.min(1440, Math.max(1, Number(p.deleteAfterMin) || 30));
    if (p.enabled !== undefined) next.enabled = !!p.enabled;
    if (p.token) next.token = String(p.token).trim();
    cfg = next;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
    stop(); start();
  }
  const publicConfig = () => { const { token: t, ...rest } = cfg; return { ...rest, tokenSet: !!token(), tokenFromEnv: !!process.env.DISCORD_BOT_TOKEN }; };

  // 채널에 알림 올리기 (예: 방송 경기 시작). 채널이 아직 없으면 무시
  async function notify(channelId, content, userIds = []) {
    if (st.status !== 'ready' || !channelId) return false;
    try { await post(channelId, { content, allowed_mentions: { users: userIds } }); return true; }
    catch (e) { console.log('  ✖ 디스코드 알림 실패:', e.message); return false; }
  }

  return { start, stop, kick, notify, resolve, setConfig, publicConfig, status: () => ({ ...st }), api, recheck: async () => { if (st.status === 'ready') { st.problems = await checkSetup().catch(e => ['권한 점검 실패: ' + e.message]); ctx.changed(); } return st.problems || []; } };
}

module.exports = { createBot, isId };
