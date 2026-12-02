/**
 * (주)에스앤더블류 구매 관리 대시보드 — Cloudflare Worker + D1 (SQLite) API
 * - 정적 파일(index.html, data/*.js, 통장사본/*)은 env.ASSETS로 제공
 * - /api/* 요청은 Cloudflare D1(snw-gume-db)과 연동하여 실시간 동기화 및 중복 제거
 * - 쓰기/삭제(POST, DELETE)는 Cloudflare 환경변수 ADMIN_PIN 검증 필수
 */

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
        created_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
      )
    `),
    db.prepare(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_supplies_delta_unique
      ON supplies_delta (date, vendor, item, spec, qty, unit_price, amount, remark)
    `)
  ]);
  schemaEnsured = true;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin'
    }
  });
}

function verifyAdminPin(request, env, bodyPin = '') {
  const configuredPin = (env.ADMIN_PIN || '').trim();
  if (!configuredPin) {
    return {
      ok: false,
      status: 403,
      error: 'PIN_NOT_CONFIGURED',
      message: 'Cloudflare Worker 설정(Variables and Secrets)에서 ADMIN_PIN 환경변수를 먼저 등록해 주세요.'
    };
  }
  const providedPin = (request.headers.get('X-Admin-Pin') || bodyPin || '').trim();
  if (!providedPin || providedPin !== configuredPin) {
    return {
      ok: false,
      status: 401,
      error: 'INVALID_PIN',
      message: '관리자 비밀번호(ADMIN_PIN)가 올바르지 않습니다.'
    };
  }
  return { ok: true };
}

function normalizeRow(r) {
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
  return [date, vendor, item, spec, qty, unitPrice, amount, remark];
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return jsonResponse({ ok: true }, 204);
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
          const { results } = await env.DB.prepare(
            'SELECT id, date, vendor, item, spec, qty, unit_price, amount, remark FROM supplies_delta ORDER BY date DESC, id DESC'
          ).all();

          const rows = (results || []).map(row => [
            row.date,
            row.vendor,
            row.item,
            row.spec,
            row.qty,
            row.unit_price,
            row.amount,
            row.remark,
            row.id
          ]);

          return jsonResponse({ ok: true, count: rows.length, rows });
        }

        if (request.method === 'POST') {
          let payload = {};
          try {
            payload = await request.json();
          } catch {
            return jsonResponse({ ok: false, error: 'BAD_JSON', message: '잘못된 JSON 요청입니다.' }, 400);
          }

          const auth = verifyAdminPin(request, env, payload.pin);
          if (!auth.ok) {
            return jsonResponse({ ok: false, error: auth.error, message: auth.message }, auth.status);
          }

          const inputRows = Array.isArray(payload.rows) ? payload.rows : [];
          const normalized = inputRows.map(normalizeRow).filter(Boolean);
          if (normalized.length === 0) {
            return jsonResponse({ ok: false, error: 'NO_ROWS', message: '저장할 유효한 데이터가 없습니다.' }, 400);
          }

          const stmt = env.DB.prepare(`
            INSERT OR IGNORE INTO supplies_delta (date, vendor, item, spec, qty, unit_price, amount, remark)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `);

          let inserted = 0;
          // D1 batch in chunks of 100
          for (let i = 0; i < normalized.length; i += 100) {
            const chunk = normalized.slice(i, i + 100);
            const batchStmts = chunk.map(r => stmt.bind(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]));
            const res = await env.DB.batch(batchStmts);
            for (const r of res) {
              inserted += Number(r.meta?.changes || 0);
            }
          }

          const duplicatesSkipped = normalized.length - inserted;
          const totalRes = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM supplies_delta').first();

          return jsonResponse({
            ok: true,
            inserted,
            duplicatesSkipped,
            totalDelta: Number(totalRes?.cnt || 0)
          });
        }

        if (request.method === 'DELETE') {
          let payload = {};
          try {
            payload = await request.json();
          } catch {
            payload = {};
          }

          const auth = verifyAdminPin(request, env, payload.pin);
          if (!auth.ok) {
            return jsonResponse({ ok: false, error: auth.error, message: auth.message }, auth.status);
          }

          if (payload.clearAll === true) {
            const res = await env.DB.prepare('DELETE FROM supplies_delta').run();
            return jsonResponse({ ok: true, deleted: Number(res.meta?.changes || 0) });
          }

          const id = Number(payload.id || url.searchParams.get('id'));
          if (!id) {
            return jsonResponse({ ok: false, error: 'MISSING_ID', message: '삭제할 항목 ID가 없습니다.' }, 400);
          }
          const res = await env.DB.prepare('DELETE FROM supplies_delta WHERE id = ?').bind(id).run();
          return jsonResponse({ ok: true, deleted: Number(res.meta?.changes || 0) });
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
