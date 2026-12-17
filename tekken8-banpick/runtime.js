// 공용 실행 도구 — 방송용(tekken8-banpick)과 비방송용(tekken8-banpick-rooms)이 같은 파일을 씁니다.
// 고칠 때는 두 폴더의 runtime.js를 똑같이 맞춰 주세요. (의존성 없음, Node 22+)
//
//  - loadEnv:       프로그램 폴더의 .env 파일을 읽어 설정값으로 사용
//  - setupLogging:  검은 창 메시지를 logs/ 폴더에도 시간과 함께 저장 (비밀값은 가림)
//  - createTunnel:  Cloudflare 터널 연결 (임시 주소 / 고정 주소), 끊기면 자동 재연결
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// ---------------- .env ----------------
function loadEnv(root) {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return false;
  try { process.loadEnvFile(file); return true; }
  catch (e) { console.log('  ⚠ .env 파일을 읽지 못했습니다: ' + e.message); return false; }
}

// ---------------- 로그 ----------------
// 로그·화면에 비밀값이 남지 않도록 가림: 선수 링크 키, Cloudflare 터널 토큰(eyJ...), .env의 토큰 값
function scrub(text) {
  let t = String(text)
    .replace(/key=[A-Za-z0-9_-]+/g, 'key=***')
    .replace(/eyJ[A-Za-z0-9_-]{20,}={0,2}/g, '***');
  for (const k of ['CF_TUNNEL_TOKEN', 'DISCORD_BOT_TOKEN']) {
    const v = process.env[k];
    if (v && v.length >= 8) t = t.split(v).join('***');
  }
  return t;
}
function setupLogging(root) {
  const dir = path.join(root, 'logs');
  let stream = null, file = null;
  const now = () => new Date().toLocaleString('sv-SE');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), z = n => String(n).padStart(2, '0');
    file = path.join(dir, `server-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.log`);
    stream = fs.createWriteStream(file, { flags: 'a' });
  } catch {}
  const logLine = text => { if (stream) try { stream.write(`[${now()}] ${scrub(text)}\n`); } catch {} };
  for (const lvl of ['log', 'warn', 'error']) {
    const orig = console[lvl].bind(console);
    console[lvl] = (...a) => {
      const msg = a.map(x => x instanceof Error ? (x.stack || x.message) : typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
      orig(scrub(msg)); logLine(msg);
    };
  }
  // 예상 못한 오류로 서버가 꺼지지 않게 기록만 하고 계속 실행 (포트 충돌 같은 시작 오류는 종료)
  process.on('uncaughtException', e => {
    console.error('  ✖ 예상치 못한 오류:', e);
    if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) setTimeout(() => process.exit(1), 300);
  });
  process.on('unhandledRejection', e => console.error('  ✖ 처리되지 않은 오류:', e));
  process.on('exit', code => { if (file) try { fs.appendFileSync(file, `[${now()}] 서버 종료 (코드 ${code})\n`); } catch {} });
  return logLine;
}

// ---------------- Cloudflare 터널 ----------------
// TUNNEL_MODE=quick (기본): 무료 임시 주소 (xxxx.trycloudflare.com). 계정·도메인 불필요. 다시 연결하면 주소가 바뀜
// TUNNEL_MODE=named       : 내 도메인의 고정 주소. CF_TUNNEL_TOKEN(터널 토큰)과 PUBLIC_URL(내 주소)이 필요
function tunnelConfig() {
  const raw = String(process.env.TUNNEL_MODE || 'quick').trim().toLowerCase();
  const mode = ['named', 'fixed', '고정'].includes(raw) ? 'named' : 'quick';
  let url = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  return { mode, token: String(process.env.CF_TUNNEL_TOKEN || '').trim(), url, rawMode: raw };
}

function createTunnel({ root, port, extraCandidates = [], logLine = () => {}, onChange = () => {}, onUrlChanged = () => {} }) {
  const cfg = tunnelConfig();
  const state = { status: 'off', mode: cfg.mode, url: null, message: '' };
  const candidates = [path.join(root, 'cloudflared.exe'), path.join(root, 'cloudflared'), path.join(root, '..', 'cloudflared.exe'), ...extraCandidates, 'cloudflared'];
  let proc = null, stopping = false, retry = 0, upAt = 0, lastUrl = null;
  const set = (patch, say) => { Object.assign(state, patch); if (say) console.log(say); onChange(); };

  function start() {
    stopping = false;
    if (cfg.mode === 'named') {
      if (!cfg.token) return set({ status: 'error', message: '고정 주소 모드인데 .env의 CF_TUNNEL_TOKEN(터널 토큰)이 비어 있습니다. 사용설명서의 "고정 주소" 항목을 확인하세요.' }, '  ✖ .env의 CF_TUNNEL_TOKEN이 비어 있습니다.');
      if (!cfg.url) return set({ status: 'error', message: '고정 주소 모드인데 .env의 PUBLIC_URL(내 주소)이 비어 있습니다. 예: https://banpick.내도메인.com' }, '  ✖ .env의 PUBLIC_URL이 비어 있습니다.');
      set({ status: 'starting', url: null, message: '' }, `  ▸ 고정 주소로 연결하는 중... (${cfg.url})`);
    } else {
      set({ status: 'starting', url: null, message: '' }, '  ▸ 온라인 임시 주소를 받는 중... (10초 정도 걸립니다)');
    }
    tryBin(0);
  }

  function tryBin(i) {
    const bin = candidates[i];
    if (!bin) return set({ status: 'error', message: 'cloudflared 프로그램을 찾을 수 없습니다. 사용설명서의 "cloudflared 준비"를 참고해 설치하거나 cloudflared.exe를 프로그램 폴더에 넣어 주세요.' }, '  ✖ cloudflared 프로그램을 찾을 수 없습니다.');
    if (bin.includes(path.sep) && !fs.existsSync(bin)) return tryBin(i + 1);
    // 연결 방식: 기본 http2(TCP). cloudflared 기본값인 QUIC(UDP)은 일부 Windows PC · 네트워크에서
    // "datagram manager error … wsasendto: … lacked sufficient buffer space" 오류로 대회 중에 끊긴다 (v1.3, ADR-0008).
    // .env 의 TUNNEL_PROTOCOL=quic 으로 되돌릴 수 있음.
    const proto = /^(quic|http2|auto)$/i.test(String(process.env.TUNNEL_PROTOCOL || '').trim()) ? String(process.env.TUNNEL_PROTOCOL).trim().toLowerCase() : 'http2';
    const args = cfg.mode === 'named'
      ? ['tunnel', '--no-autoupdate', '--protocol', proto, 'run']                // 토큰은 명령줄이 아닌 환경 변수로 전달 (작업 관리자 등에 노출 방지)
      : ['tunnel', '--no-autoupdate', '--protocol', proto, '--url', `http://127.0.0.1:${port}`];
    const env = cfg.mode === 'named' ? { ...process.env, TUNNEL_TOKEN: cfg.token } : process.env;
    const p = spawn(bin, args, { windowsHide: true, env });
    let started = false, buf = '', authError = false;
    p.on('error', e => {
      if (!started && e.code === 'ENOENT') return tryBin(i + 1);
      set({ status: 'error', message: e.message }, '  ✖ cloudflared 실행 오류: ' + e.message);
    });
    const onData = d => {
      started = true;
      buf += String(d);
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const ln of lines) {
        // 경고·오류와 연결 상태는 로그 파일에 남김 (원인 추적용)
        if (/\b(ERR|WRN)\b|Registered tunnel connection|Unregistered tunnel connection|Retrying connection|Lost connection/i.test(ln)) logLine('[cloudflared] ' + ln.trim());
        if (cfg.mode === 'named') {
          if (/Unauthorized|invalid.*(token|secret)|token.*invalid|failed to unmarshal|Provided Tunnel token is not valid/i.test(ln)) authError = true;
          if (/Registered tunnel connection/i.test(ln) && state.status !== 'up') {
            upAt = Date.now();
            set({ status: 'up', url: cfg.url, message: '' }, `  ✔ 고정 주소 연결됨: ${cfg.url}  (선수용 링크는 운영자 화면에 표시)`);
          }
        } else {
          const m = ln.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
          if (m && state.url !== m[0]) {
            upAt = Date.now();
            set({ status: 'up', url: m[0], message: '' }, `  ✔ 온라인 주소 발급: ${m[0]}  (선수용 링크는 운영자 화면에 표시)`);
            if (lastUrl && lastUrl !== m[0]) onUrlChanged(m[0], lastUrl);
            lastUrl = m[0];
          }
        }
      }
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('exit', code => {
      if (proc === p) proc = null;
      if (stopping || !started) return;
      if (Date.now() - upAt > 120000) retry = 0;   // 2분 이상 잘 유지됐으면 재시도 간격 초기화
      retry++;
      const wait = authError ? 60 : ([3, 5, 10, 20][retry - 1] || 30);
      const why = authError ? '터널 토큰이 올바르지 않습니다. .env의 CF_TUNNEL_TOKEN을 확인하세요.' : `터널이 끊어졌습니다 (코드 ${code}).`;
      // 고정 주소는 다시 연결돼도 주소가 같으므로 url을 유지 (선수 링크가 그대로 유효)
      set({ status: 'reconnecting', url: cfg.mode === 'named' ? cfg.url : null, message: `${why} ${wait}초 뒤 자동으로 다시 연결합니다... (${retry}번째)` }, `  ✖ ${why} ${wait}초 뒤 다시 연결합니다 (${retry}번째)`);
      setTimeout(() => { if (!stopping) tryBin(i); }, wait * 1000);
    });
    proc = p;
  }

  function stop() { stopping = true; try { proc && proc.kill(); } catch {} }
  process.on('exit', stop);
  return { state, start, stop, config: { mode: cfg.mode, url: cfg.url, hasToken: !!cfg.token } };
}

module.exports = { loadEnv, setupLogging, createTunnel, scrub };
