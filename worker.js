/**
 * (주)에스앤더블류 구매 관리 대시보드 — Cloudflare Worker + D1 (SQLite) API
 * - [사이트 비밀번호] 모든 요청(정적 파일·통장사본·data·API)은 로그인 쿠키가 있어야 접근 가능
 *     · 비밀번호: Cloudflare 비밀값 SITE_PASSWORD (미설정 시 사이트 전체 차단 = 안전한 기본값)
 *     · 브라우저를 닫으면 로그아웃 (세션 쿠키, 최대 1일), 같은 IP 5회 실패 시 15분 잠금 (D1 auth_attempts 테이블)
 *     · wrangler.jsonc 의 assets.run_worker_first: true 로 정적 파일도 이 Worker를 먼저 거침
 * - 정적 파일(index.html, data/*.js, 통장사본/*)은 로그인 확인 후 env.ASSETS로 제공
 * - /api/* 요청은 Cloudflare D1(snw-gume-db)과 연동하여 소모품·부자재·원자재 실시간 동기화 및 중복 제거
 * - 쓰기/삭제(POST, DELETE)는 Cloudflare 환경변수 ADMIN_PIN 검증 필수 (5회 실패 시 15분 잠금)
 * - API는 같은 사이트(대시보드 자기 주소)에서만 호출 가능 (다른 사이트 CORS 허용 안 함)
 */

const SESSION_COOKIE = 'snw_session';
// 로그인은 브라우저를 닫으면 끝남. 폰처럼 브라우저를 거의 닫지 않는 경우를 위해 최대 1일 후 자동 만료
const SESSION_DAYS = 1;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
// 로그인 없이 열리는 경로 (민감정보 없음: 앱 아이콘·PWA 설정·로그인/로그아웃)
const PUBLIC_PATHS = new Set(['/manifest.json', '/sw.js', '/favicon.ico', '/__login', '/__logout']);
const PUBLIC_PREFIXES = ['/icons/'];

let schemaEnsured = false;

async function ensureSchema(db) {
  if (schemaEnsured) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS supplies_delta (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        vendor TEXT NOT NULL,
        item TEXT NOT NULL,
        spec TEXT NOT NULL DEFAULT '',
        qty REAL NOT NULL DEFAULT 0,
        unit_price REAL NOT NULL DEFAULT 0,
        amount REAL NOT NULL DEFAULT 0,
        remark TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS material_delta (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        date TEXT NOT NULL,
        vendor TEXT NOT NULL,
        item TEXT NOT NULL,
        spec TEXT NOT NULL DEFAULT '',
        qty REAL NOT NULL DEFAULT 0,
        unit_price REAL NOT NULL DEFAULT 0,
        amount REAL NOT NULL DEFAULT 0,
        remark TEXT NOT NULL DEFAULT '',
        material TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
      )
    `)
  ]);

  // Migrate existing tables to add seq column & replace old unique index if needed
  try { await db.prepare('ALTER TABLE supplies_delta ADD COLUMN seq INTEGER NOT NULL DEFAULT 1').run(); } catch {}
  try { await db.prepare('ALTER TABLE material_delta ADD COLUMN seq INTEGER NOT NULL DEFAULT 1').run(); } catch {}
  try { await db.prepare('DROP INDEX IF EXISTS idx_supplies_delta_unique').run(); } catch {}
  try { await db.prepare('DROP INDEX IF EXISTS idx_material_delta_unique').run(); } catch {}

  await db.batch([
    db.prepare(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_supplies_delta_unique_seq
      ON supplies_delta (date, vendor, item, spec, qty, unit_price, amount, remark, seq)
    `),
    db.prepare(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_material_delta_unique_seq
      ON material_delta (category, date, vendor, item, spec, qty, unit_price, amount, remark, material, seq)
    `)
  ]);

  schemaEnsured = true;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    }
  });
}

async function verifyAdminPin(request, env, bodyPin = '') {
  const configuredPin = (env.ADMIN_PIN || '').trim();
  if (!configuredPin) {
    return {
      ok: false,
      status: 403,
      error: 'PIN_NOT_CONFIGURED',
      message: 'Cloudflare Worker 설정(Variables and Secrets)에서 ADMIN_PIN 환경변수를 먼저 등록해 주세요.'
    };
  }
  const lockKey = 'admin:' + clientIp(request);
  const lock = await getLock(env, lockKey);
  if (lock.locked) {
    return {
      ok: false,
      status: 429,
      error: 'TOO_MANY_ATTEMPTS',
      message: `관리자 PIN을 ${MAX_FAILS}회 이상 틀려 잠겼습니다. 약 ${lock.minutesLeft}분 후 다시 시도해 주세요.`
    };
  }
  const providedPin = (request.headers.get('X-Admin-Pin') || bodyPin || '').trim();
  if (!providedPin || !(await safeEqual(providedPin, configuredPin))) {
    const left = await recordFail(env, lockKey);
    return {
      ok: false,
      status: 401,
      error: 'INVALID_PIN',
      message: left > 0
        ? `관리자 비밀번호(ADMIN_PIN)가 올바르지 않습니다. (남은 시도 ${left}회)`
        : `관리자 PIN을 ${MAX_FAILS}회 틀려 ${LOCK_MINUTES}분간 잠겼습니다.`
    };
  }
  await clearFails(env, lockKey);
  return { ok: true };
}

// ==========================================================
// 사이트 비밀번호 로그인 (세션 쿠키 + 실패 횟수 잠금)
// ==========================================================
const enc = new TextEncoder();

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
}

function b64url(buf) {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(str) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(str)));
}

// 길이·내용에 따른 응답시간 차이로 비밀번호가 추측되지 않도록 해시 후 고정시간 비교
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

async function hmac(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

// 세션 서명 키 = 사이트 비밀번호 → 비밀번호를 바꾸면 기존 로그인 전부 자동 만료
async function makeSessionToken(env) {
  const exp = Date.now() + SESSION_DAYS * 86400 * 1000;
  return `${exp}.${await hmac(env.SITE_PASSWORD, 'snw-session|' + exp)}`;
}

async function isLoggedIn(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)'));
  if (!m) return false;
  const [expStr, sig] = m[1].split('.');
  const exp = Number(expStr);
  if (!exp || !sig || exp < Date.now()) return false;
  // 예전(30일 유지) 설정으로 발급된 로그인은 무효 처리 → 다시 비밀번호 입력
  if (exp > Date.now() + SESSION_DAYS * 86400 * 1000) return false;
  return safeEqual(sig, await hmac(env.SITE_PASSWORD, 'snw-session|' + exp));
}

let authSchemaEnsured = false;
async function ensureAuthSchema(db) {
  if (authSchemaEnsured) return;
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS auth_attempts (
      k TEXT PRIMARY KEY,
      fails INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    )
  `).run();
  authSchemaEnsured = true;
}

async function getLock(env, k) {
  if (!env.DB) return { locked: false };
  try {
    await ensureAuthSchema(env.DB);
    const row = await env.DB.prepare('SELECT locked_until FROM auth_attempts WHERE k = ?').bind(k).first();
    const until = row ? Number(row.locked_until) : 0;
    if (until > Date.now()) return { locked: true, minutesLeft: Math.ceil((until - Date.now()) / 60000) };
  } catch (e) { /* 잠금 기록 실패 시에도 로그인 자체는 비밀번호로 계속 보호됨 */ }
  return { locked: false };
}

// 실패 1회 기록, 남은 시도 횟수 반환 (0이면 방금 잠김)
async function recordFail(env, k) {
  if (!env.DB) return MAX_FAILS;
  try {
    await ensureAuthSchema(env.DB);
    const now = Date.now();
    const row = await env.DB.prepare('SELECT fails, updated_at FROM auth_attempts WHERE k = ?').bind(k).first();
    // 마지막 실패 후 잠금시간 이상 지났으면 횟수 초기화
    let fails = row && (now - Number(row.updated_at)) < LOCK_MINUTES * 60000 ? Number(row.fails) + 1 : 1;
    let lockedUntil = 0;
    if (fails >= MAX_FAILS) { lockedUntil = now + LOCK_MINUTES * 60000; }
    await env.DB.prepare(`
      INSERT INTO auth_attempts (k, fails, locked_until, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(k) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until, updated_at = excluded.updated_at
    `).bind(k, fails >= MAX_FAILS ? 0 : fails, lockedUntil, now).run();
    return Math.max(0, MAX_FAILS - fails);
  } catch (e) {
    return MAX_FAILS;
  }
}

async function clearFails(env, k) {
  if (!env.DB) return;
  try {
    await ensureAuthSchema(env.DB);
    await env.DB.prepare('DELETE FROM auth_attempts WHERE k = ?').bind(k).run();
  } catch (e) {}
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 로그인 후 돌아갈 주소: 같은 사이트 내부 경로만 허용 (외부 사이트로 튕기는 것 방지)
function safeNext(next) {
  next = String(next || '/');
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\') || next.startsWith('/__')) return '/';
  // 화면(페이지)이 아닌 파일 주소(data/*.js, 통장사본 PDF 등)로는 돌려보내지 않음
  // (주소창 자동완성으로 파일 주소에 접속한 경우 로그인 후 코드가 그대로 보이는 문제 방지)
  const lastSeg = next.split(/[?#]/)[0].split('/').pop();
  if (/\.[A-Za-z0-9]+$/.test(lastSeg) && !/\.html?$/i.test(lastSeg)) return '/';
  return next;
}

function loginPage(message, next, status = 401) {
  const html = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#1e3a8a">
<title>로그인 - 에스앤더블류 구매 대시보드</title>
<link rel="icon" href="/icons/icon-192.png">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: 'Pretendard', -apple-system, 'Malgun Gothic', sans-serif; background: #f1f5f9; padding: 16px; }
  .card { width: 100%; max-width: 360px; background: #fff; border-radius: 14px; padding: 28px 24px;
          box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12); }
  h1 { font-size: 1.15rem; margin: 0 0 6px; color: #0f172a; }
  p.sub { margin: 0 0 20px; color: #64748b; font-size: 0.88rem; }
  label { display: block; font-size: 0.85rem; font-weight: 600; color: #334155; margin-bottom: 6px; }
  input[type=password] { width: 100%; padding: 12px; font-size: 1rem; border: 1px solid #cbd5e1; border-radius: 8px; }
  input[type=password]:focus { outline: 2px solid #3b82f6; border-color: #3b82f6; }
  button { width: 100%; margin-top: 14px; padding: 12px; font-size: 1rem; font-weight: 700; color: #fff;
           background: #1e3a8a; border: 0; border-radius: 8px; cursor: pointer; }
  button:hover { background: #1e40af; }
  .msg { margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; font-size: 0.86rem;
         background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/__login">
    <h1>📦 에스앤더블류 구매 대시보드</h1>
    <p class="sub">사내 전용 페이지입니다. 비밀번호를 입력해 주세요.</p>
    ${message ? `<div class="msg" role="alert">${escapeHtml(message)}</div>` : ''}
    <label for="pw">비밀번호</label>
    <input id="pw" type="password" name="password" autocomplete="current-password" required autofocus>
    <input type="hidden" name="next" value="${escapeHtml(next || '/')}">
    <button type="submit">로그인</button>
  </form>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Frame-Options': 'DENY'
    }
  });
}

// maxAgeSec 생략 = 브라우저 세션 쿠키 (브라우저를 닫으면 로그아웃)
function sessionCookie(value, maxAgeSec) {
  const maxAge = maxAgeSec === undefined ? '' : ` Max-Age=${maxAgeSec};`;
  return `${SESSION_COOKIE}=${value}; Path=/;${maxAge} HttpOnly; Secure; SameSite=Lax`;
}

async function handleLogin(request, env) {
  if (request.method !== 'POST') {
    return Response.redirect(new URL('/', request.url).toString(), 303);
  }
  let password = '', next = '/';
  try {
    const form = await request.formData();
    password = String(form.get('password') || '');
    next = safeNext(form.get('next'));
  } catch (e) {}

  const lockKey = 'site:' + clientIp(request);
  const lock = await getLock(env, lockKey);
  if (lock.locked) {
    return loginPage(`비밀번호를 ${MAX_FAILS}회 이상 틀려 잠겼습니다. 약 ${lock.minutesLeft}분 후 다시 시도해 주세요.`, next, 429);
  }
  if (!password || !(await safeEqual(password, env.SITE_PASSWORD))) {
    const left = await recordFail(env, lockKey);
    return loginPage(
      left > 0 ? `비밀번호가 올바르지 않습니다. (남은 시도 ${left}회)` : `비밀번호를 ${MAX_FAILS}회 틀려 ${LOCK_MINUTES}분간 잠겼습니다.`,
      next,
      left > 0 ? 401 : 429
    );
  }
  await clearFails(env, lockKey);
  return new Response(null, {
    status: 303,
    headers: {
      'Location': next,
      'Set-Cookie': sessionCookie(await makeSessionToken(env)),
      'Cache-Control': 'no-store'
    }
  });
}

function handleLogout() {
  return new Response(null, {
    status: 303,
    headers: { 'Location': '/', 'Set-Cookie': sessionCookie('', 0), 'Cache-Control': 'no-store' }
  });
}

function isPublicPath(pathname) {
  return PUBLIC_PATHS.has(pathname) || PUBLIC_PREFIXES.some(p => pathname.startsWith(p));
}

// 로그인 확인. 통과하면 null, 아니면 막는 응답을 반환
async function requireLogin(request, env, url) {
  if (!(env.SITE_PASSWORD || '').trim()) {
    // 비밀번호 미설정 시 공개하지 않고 전체 차단 (안전한 기본값)
    return new Response(
      '사이트 비밀번호(SITE_PASSWORD)가 설정되지 않아 접속이 차단되었습니다.\n' +
      'Cloudflare 대시보드 > Workers & Pages > gume > Settings > Variables and Secrets 에서 SITE_PASSWORD(Secret)를 등록해 주세요.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } }
    );
  }
  if (await isLoggedIn(request, env)) return null;

  if (url.pathname.startsWith('/api/')) {
    // 401은 클라이언트가 '관리자 PIN 오류'로 해석하므로 로그인 만료는 403으로 구분
    return jsonResponse({ ok: false, error: 'LOGIN_REQUIRED', message: '로그인이 만료되었습니다. 페이지를 새로고침한 뒤 비밀번호로 다시 로그인해 주세요.' }, 403);
  }
  const accept = request.headers.get('Accept') || '';
  if (request.method === 'GET' && (request.mode === 'navigate' || accept.includes('text/html'))) {
    return loginPage('', url.pathname + url.search);
  }
  return new Response('로그인이 필요합니다.', { status: 401, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function normalizeCategory(cat) {
  if (cat === 'submaterials' || cat === 'rawmaterials') return cat;
  return 'consumables';
}

function normalizeRow(r, includeMaterial = false) {
  if (!Array.isArray(r) || r.length < 3) return null;
  const date = String(r[0] || '').trim();
  const vendor = String(r[1] || '').trim();
  const item = String(r[2] || '').trim();
  if (!date || (!vendor && !item)) return null;
  const spec = String(r[3] || '').trim();
  const qty = Number(r[4]) || 0;
  const unitPrice = Number(r[5]) || 0;
  const amount = Number(r[6]) || 0;
  const remark = String(r[7] || '').trim();
  if (includeMaterial) {
    const material = String(r[8] || '').trim();
    return [date, vendor, item, spec, qty, unitPrice, amount, remark, material];
  }
  return [date, vendor, item, spec, qty, unitPrice, amount, remark];
}

function mapSupplyRow(row) {
  return [row.date, row.vendor, row.item, row.spec, row.qty, row.unit_price, row.amount, row.remark, row.id];
}

function mapMaterialRow(row) {
  return [row.date, row.vendor, row.item, row.spec, row.qty, row.unit_price, row.amount, row.remark, row.material || '', row.id];
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 0. 로그인/로그아웃 처리
    if (url.pathname === '/__logout') return handleLogout();
    if (url.pathname === '/__login') {
      if (!(env.SITE_PASSWORD || '').trim()) return requireLogin(request, env, url);
      return handleLogin(request, env);
    }

    // 1. 공개 경로(아이콘·PWA 설정) 외에는 모두 로그인 필요
    if (!isPublicPath(url.pathname)) {
      const blocked = await requireLogin(request, env, url);
      if (blocked) return blocked;
    }

    if (url.pathname === '/api/health') {
      return jsonResponse({
        ok: true,
        d1Connected: Boolean(env.DB),
        pinConfigured: Boolean((env.ADMIN_PIN || '').trim())
      });
    }

    if (url.pathname === '/api/supplies') {
      if (!env.DB) {
        return jsonResponse({ ok: false, error: 'NO_DB', message: 'D1 데이터베이스(DB)가 연결되지 않았습니다.' }, 500);
      }

      try {
        await ensureSchema(env.DB);

        if (request.method === 'GET') {
          if (url.searchParams.get('all') === '1') {
            const [supRes, matRes] = await env.DB.batch([
              env.DB.prepare('SELECT id, date, vendor, item, spec, qty, unit_price, amount, remark FROM supplies_delta ORDER BY date DESC, id DESC'),
              env.DB.prepare('SELECT id, category, date, vendor, item, spec, qty, unit_price, amount, remark, material FROM material_delta ORDER BY date DESC, id DESC')
            ]);
            const consumables = (supRes.results || []).map(mapSupplyRow);
            const submaterials = [];
            const rawmaterials = [];
            for (const row of (matRes.results || [])) {
              if (row.category === 'submaterials') submaterials.push(mapMaterialRow(row));
              else if (row.category === 'rawmaterials') rawmaterials.push(mapMaterialRow(row));
            }
            return jsonResponse({
              ok: true,
              consumables,
              submaterials,
              rawmaterials,
              rows: consumables
            });
          }

          const category = normalizeCategory(url.searchParams.get('category'));
          if (category === 'consumables') {
            const { results } = await env.DB.prepare(
              'SELECT id, date, vendor, item, spec, qty, unit_price, amount, remark FROM supplies_delta ORDER BY date DESC, id DESC'
            ).all();
            const rows = (results || []).map(mapSupplyRow);
            return jsonResponse({ ok: true, category, count: rows.length, rows });
          } else {
            const { results } = await env.DB.prepare(
              'SELECT id, date, vendor, item, spec, qty, unit_price, amount, remark, material FROM material_delta WHERE category = ? ORDER BY date DESC, id DESC'
            ).bind(category).all();
            const rows = (results || []).map(mapMaterialRow);
            return jsonResponse({ ok: true, category, count: rows.length, rows });
          }
        }

        if (request.method === 'POST') {
          let payload = {};
          try {
            payload = await request.json();
          } catch {
            return jsonResponse({ ok: false, error: 'BAD_JSON', message: '잘못된 JSON 요청입니다.' }, 400);
          }

          const auth = await verifyAdminPin(request, env, payload.pin);
          if (!auth.ok) {
            return jsonResponse({ ok: false, error: auth.error, message: auth.message }, auth.status);
          }

          const category = normalizeCategory(payload.category || url.searchParams.get('category'));
          const isMaterial = category !== 'consumables';
          const inputRows = Array.isArray(payload.rows) ? payload.rows : [];
          const normalized = inputRows.map(r => normalizeRow(r, isMaterial)).filter(Boolean);
          if (normalized.length === 0) {
            return jsonResponse({ ok: false, error: 'NO_ROWS', message: '저장할 유효한 데이터가 없습니다.' }, 400);
          }

          let inserted = 0;
          if (!isMaterial) {
            const existingRes = await env.DB.prepare(
              'SELECT date, vendor, item, spec, qty, unit_price, amount, remark, MAX(seq) AS max_seq FROM supplies_delta GROUP BY date, vendor, item, spec, qty, unit_price, amount, remark'
            ).all();
            const seqMap = new Map();
            for (const er of (existingRes.results || [])) {
              const k = `${er.date}|${er.vendor}|${er.item}|${er.spec}|${er.qty}|${er.unit_price}|${er.amount}|${er.remark}`;
              seqMap.set(k, Number(er.max_seq || 1));
            }
            const stmt = env.DB.prepare(`
              INSERT OR IGNORE INTO supplies_delta (date, vendor, item, spec, qty, unit_price, amount, remark, seq)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            for (let i = 0; i < normalized.length; i += 100) {
              const chunk = normalized.slice(i, i + 100);
              const batchStmts = chunk.map(r => {
                const k = `${r[0]}|${r[1]}|${r[2]}|${r[3]}|${r[4]}|${r[5]}|${r[6]}|${r[7]}`;
                const nextSeq = (seqMap.get(k) || 0) + 1;
                seqMap.set(k, nextSeq);
                return stmt.bind(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], nextSeq);
              });
              const res = await env.DB.batch(batchStmts);
              for (const r of res) inserted += Number(r.meta?.changes || 0);
            }
          } else {
            const existingRes = await env.DB.prepare(
              'SELECT date, vendor, item, spec, qty, unit_price, amount, remark, material, MAX(seq) AS max_seq FROM material_delta WHERE category = ? GROUP BY date, vendor, item, spec, qty, unit_price, amount, remark, material'
            ).bind(category).all();
            const seqMap = new Map();
            for (const er of (existingRes.results || [])) {
              const k = `${er.date}|${er.vendor}|${er.item}|${er.spec}|${er.qty}|${er.unit_price}|${er.amount}|${er.remark}|${er.material || ''}`;
              seqMap.set(k, Number(er.max_seq || 1));
            }
            const stmt = env.DB.prepare(`
              INSERT OR IGNORE INTO material_delta (category, date, vendor, item, spec, qty, unit_price, amount, remark, material, seq)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            for (let i = 0; i < normalized.length; i += 100) {
              const chunk = normalized.slice(i, i + 100);
              const batchStmts = chunk.map(r => {
                const k = `${r[0]}|${r[1]}|${r[2]}|${r[3]}|${r[4]}|${r[5]}|${r[6]}|${r[7]}|${r[8]}`;
                const nextSeq = (seqMap.get(k) || 0) + 1;
                seqMap.set(k, nextSeq);
                return stmt.bind(category, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], nextSeq);
              });
              const res = await env.DB.batch(batchStmts);
              for (const r of res) inserted += Number(r.meta?.changes || 0);
            }
          }

          const duplicatesSkipped = normalized.length - inserted;
          return jsonResponse({
            ok: true,
            category,
            inserted,
            duplicatesSkipped
          });
        }

        if (request.method === 'DELETE') {
          let payload = {};
          try {
            payload = await request.json();
          } catch {
            payload = {};
          }

          const auth = await verifyAdminPin(request, env, payload.pin);
          if (!auth.ok) {
            return jsonResponse({ ok: false, error: auth.error, message: auth.message }, auth.status);
          }

          const category = normalizeCategory(payload.category || url.searchParams.get('category'));
          const isMaterial = category !== 'consumables';

          if (payload.clearAll === true) {
            const res = isMaterial
              ? await env.DB.prepare('DELETE FROM material_delta WHERE category = ?').bind(category).run()
              : await env.DB.prepare('DELETE FROM supplies_delta').run();
            return jsonResponse({ ok: true, category, deleted: Number(res.meta?.changes || 0) });
          }

          const id = Number(payload.id || url.searchParams.get('id'));
          if (!id) {
            return jsonResponse({ ok: false, error: 'MISSING_ID', message: '삭제할 항목 ID가 없습니다.' }, 400);
          }
          const res = isMaterial
            ? await env.DB.prepare('DELETE FROM material_delta WHERE id = ? AND category = ?').bind(id, category).run()
            : await env.DB.prepare('DELETE FROM supplies_delta WHERE id = ?').bind(id).run();
          return jsonResponse({ ok: true, category, deleted: Number(res.meta?.changes || 0) });
        }

        return jsonResponse({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
      } catch (err) {
        return jsonResponse({ ok: false, error: 'DB_ERROR', message: err.message || String(err) }, 500);
      }
    }

    // Serve static dashboard assets
    return env.ASSETS.fetch(request);
  }
};
