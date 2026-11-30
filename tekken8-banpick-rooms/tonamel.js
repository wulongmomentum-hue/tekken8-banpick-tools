// Tonamel 대진 가져오기 (의존성 없음)
// Tonamel 웹페이지가 내부적으로 쓰는 GraphQL을 그대로 호출합니다. 공식 공개 API가 아니므로
// Tonamel 사이트 구조가 바뀌면 동작하지 않을 수 있습니다 (그때는 붙여넣기 가져오기를 쓰세요).
const BASE = 'https://tonamel.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// "https://tonamel.com/competition/OJBD6/tournament?tournament_id=..." 또는 "OJBD6"
function parseUrl(input) {
  const s = String(input || '').trim();
  let m = s.match(/competition\/([A-Za-z0-9]+)/);
  const competitionId = m ? m[1] : (/^[A-Za-z0-9]{4,10}$/.test(s) ? s : null);
  if (!competitionId) throw new Error('Tonamel 대회 주소를 확인해 주세요. (예: https://tonamel.com/competition/ABCDE)');
  m = s.match(/[?&]tournament_id=([A-Za-z0-9_\-=%]+)/);
  return { competitionId, tournamentId: m ? decodeURIComponent(m[1]) : null };
}

async function session() {
  const r = await fetch(BASE + '/api/csrf_token', { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!r.ok) throw new Error(`Tonamel 접속 실패 (HTTP ${r.status})`);
  const cookie = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || ''])
    .map(c => c.split(';')[0]).filter(Boolean).join('; ');
  const { csrf_token } = await r.json();
  if (!csrf_token) throw new Error('Tonamel 응답 형식이 바뀌었습니다 (csrf_token 없음).');
  return { cookie, token: csrf_token };
}

async function gql(sess, path, referer, body) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: '*/*', 'user-agent': UA, 'x-csrf-token': sess.token, cookie: sess.cookie, referer, origin: BASE },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Tonamel 요청 실패 (HTTP ${r.status})`);
  let j; try { j = JSON.parse(text); } catch { throw new Error('Tonamel 응답을 읽을 수 없습니다.'); }
  if (j.errors && j.errors.length) {
    const m = j.errors[0].message || '';
    throw new Error(/not found/i.test(m) ? 'Tonamel에서 대회를 찾을 수 없습니다. 주소를 확인해 주세요.' : 'Tonamel 오류: ' + (m || '알 수 없음'));
  }
  return j.data;
}

const TABS_Q = 'query T($competitionId: ID!) { competition(id: $competitionId) { id title useMultiPhaseTournament tournaments { id title phase style } } }';
const BLOCKS_Q = `query B($blockFilter: BlockFilter!, $matchupFilter: MatchupFilter!) {
  blocks(filter: $blockFilter) { edges { node { side matchups(filter: $matchupFilter) { edges { node {
    id label round root status
    competitors { edges { node { index status scores { score } participant { name } } } }
    nextMatchups { edges { node { type } } }
  } } } } } } }`;
const filt = side => ({ blockFilter: { first: 0, after: '', last: 0, before: '', side }, matchupFilter: { first: 0, after: '', last: 0, before: '' } });

const isDouble = style => style === 'DOUBLE_ELIMINATION';
const isSingle = style => /^SINGLE_ELIMINATION/.test(style);   // SINGLE_ELIMINATION, SINGLE_ELIMINATION_WITH_3RD_PLAYOFF

// 라운드 이름 (Tonamel 화면 표기와 맞춤). 반환: 경기 → 이름
function roundNamer(style, side, list) {
  const max = Math.max(...list.map(m => m.round));
  if (!isDouble(style)) {
    // 싱글: 결승 = 최종 경기(root). 3위 결정전은 데이터상 결승보다 뒤 라운드로 오므로 따로 구분
    const fin = list.find(m => m.root);
    const F = fin ? fin.round : max;
    return m => (!m.root && m.round >= F) ? '3위 결정전' : m.round === F ? '결승' : m.round === F - 1 ? '준결승' : `${m.round}회전`;
  }
  if (side === 'LOSERS') return m => m.round === max ? '패자 결승' : m.round === max - 1 ? '패자 준결승' : `패자 ${m.round}회전`;
  // 승자 진영: 그랜드 파이널(다음 경기 type=BOTH가 있으면 리셋 존재)
  const gfWithReset = list.find(m => m.next.includes('BOTH'));
  const gf = gfWithReset ? gfWithReset.round : max;
  return m => { const r = m.round; return r === gf + 1 ? '그랜드 파이널 리셋' : r === gf ? '그랜드 파이널' : r === gf - 1 ? '승자 결승' : r === gf - 2 ? '승자 준결승' : `승자 ${r}회전`; };
}

async function fetchTonamel(input) {
  const { competitionId, tournamentId: tid } = parseUrl(input);
  const sess = await session();
  const ref = `${BASE}/competition/${competitionId}/tournament`;
  const comp = (await gql(sess, '/graphql/competition_management', ref, { operationName: 'T', variables: { competitionId }, query: TABS_Q })).competition;
  if (!comp) throw new Error('Tonamel에서 대회를 찾을 수 없습니다.');
  const ts = comp.tournaments || [];
  const t = tid ? ts.find(x => x.id === tid) : ts[0];
  if (!t) throw new Error('토너먼트 표를 찾을 수 없습니다. 대회의 "토너먼트 표" 페이지 주소를 넣어 주세요.');
  if (!isDouble(t.style) && !isSingle(t.style)) throw new Error(`지원하지 않는 대회 방식입니다 (${t.style}). 붙여넣기로 가져와 주세요.`);
  // 더블: 승자조/패자조 따로 요청. 싱글: 진영 구분이 없어 BOTH로 요청 (WINNERS로 요청하면 0경기)
  const sides = isDouble(t.style) ? ['WINNERS', 'LOSERS'] : ['BOTH'];
  const path = `/graphql/competition/${competitionId}/tournament/${t.id}`;
  const all = [];
  for (const side of sides) {
    const d = await gql(sess, path, `${ref}?tournament_id=${t.id}`, { operationName: 'B', variables: filt(side), query: BLOCKS_Q });
    const list = [];
    for (const be of (d.blocks && d.blocks.edges) || []) for (const me of be.node.matchups.edges) {
      const m = me.node, c = m.competitors.edges.map(e => e.node);
      const who = i => c.find(x => x.index === i);
      list.push({ id: m.id, label: m.label, round: m.round, root: !!m.root, status: m.status,
        p1: who(0) && who(0).participant ? who(0).participant.name.trim() : null,
        p2: who(1) && who(1).participant ? who(1).participant.name.trim() : null,
        score: [who(0), who(1)].map(x => x && x.scores && x.scores[0] ? x.scores[0].score : null),
        winner: who(0) && who(0).status === 'WIN' ? 'p1' : who(1) && who(1).status === 'WIN' ? 'p2' : null,
        next: m.nextMatchups.edges.map(e => e.node.type) });
    }
    const name = roundNamer(t.style, side, list);
    const pre = isDouble(t.style) ? (side === 'WINNERS' ? 'W' : 'L') : '';
    list.forEach(m => all.push({ ...m, side, roundName: name(m), code: pre + m.label.replace(/^#/, '') }));
  }
  return {
    competitionId, tournamentId: t.id, title: comp.title, style: t.style,
    multiPhase: ts.length > 1,
    matches: all,
    // 대진 확정(DEFINED) = 바로 진행 가능한 경기
    playable: all.filter(m => m.status === 'DEFINED' && m.p1 && m.p2),
    counts: { closed: all.filter(m => m.status === 'CLOSED').length, undefinedCount: all.filter(m => m.status === 'UNDEFINED').length, playable: all.filter(m => m.status === 'DEFINED' && m.p1 && m.p2).length },
  };
}

module.exports = { fetchTonamel, parseUrl };
