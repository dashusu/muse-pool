// Muse 邀请码共享池 API — Cloudflare Worker + D1
// 部署见 README.md。绑定：D1 数据库绑定名 DB；环境变量/密钥 ADMIN_TOKEN（池主口令）。
// 接口：
//   GET  /api/stats            码池统计 + 最近兑换成功（打码）
//   POST /api/claim            领一个码，返回全文 + 反馈令牌
//   POST /api/submit           放码 {text}，可粘贴整段邀请文字自动提取
//   POST /api/feedback         兑换反馈 {claim_token, result: success|fail|return}
//   POST /api/admin/seed       池主批量放码 {codes:[...]}，需请求头 x-admin-token
//   GET  /api/admin/codes      池主看码列表（打码），需 x-admin-token
//   POST /api/admin/toggle     池主下架/恢复 {id, disabled}，需 x-admin-token
//   GET  /api/queue            公开排队进度（只打码）：位置/状态/优先曝光剩余/成功失败被领次数
//   POST /api/queue/lookup     查自己码的排队进度 {text}（只回打码信息）
//   POST /api/admin/priority   池主给码开/关优先曝光 {id, hours}，需 x-admin-token
// 优先曝光：兑换反馈后发一张一次性优先券，放自己的码时带上 priority_token，该码 6 小时优先被领。

const ALLOWED_ORIGINS = [
  "https://dashusu.github.io",
];

function corsHeaders(origin) {
  const ok =
    ALLOWED_ORIGINS.includes(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || "");
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,x-admin-token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function mask(code) {
  return code.slice(0, 2) + "••" + code.slice(-2);
}

// 从粘贴的整段文字里提取邀请码：优先独立成词、字母+数字混合的 6 位
function extractCode(text) {
  const tokens = String(text || "").toUpperCase().match(/[A-Z0-9]{6}/g) || [];
  const standalone = tokens.filter((t) => /[A-Z]/.test(t) && /[0-9]/.test(t));
  return standalone[0] || tokens[0] || null;
}

function validCode(code) {
  return /^[A-Z0-9]{6}$/.test(code || "");
}

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS priority_grants (" +
    "token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)"
  ).run();
  const cols = await db.prepare("PRAGMA table_info(codes)").all();
  const names = (cols.results || []).map((c) => c.name);
  if (!names.includes("priority_until")) {
    await db.prepare("ALTER TABLE codes ADD COLUMN priority_until INTEGER").run();
  }
  schemaReady = true;
}

async function rateLimit(db, req, action, limitPerHour) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const windowStart = Math.floor(Date.now() / 3600000);
  const key = await sha256Hex(ip + "|" + action + "|" + windowStart);
  const row = await db.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(key).first();
  if (row && row.count >= limitPerHour) return false;
  await db
    .prepare(
      "INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?) " +
        "ON CONFLICT(key) DO UPDATE SET count = count + 1"
    )
    .bind(key, windowStart)
    .run();
  // 顺手清掉两小时前的限流记录，避免表无限长
  await db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(windowStart - 2).run();
  return true;
}

async function stats(db) {
  const avail = await db
    .prepare("SELECT COUNT(*) AS n FROM codes WHERE disabled = 0 AND fail_count < 2")
    .first();
  const total = await db.prepare("SELECT COUNT(*) AS n FROM codes").first();
  const success = await db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'success'")
    .first();
  const fail = await db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'fail'").first();
  const claims = await db.prepare("SELECT COUNT(*) AS n FROM claims").first();
  const now = Date.now();
  const priority = await db
    .prepare("SELECT COUNT(*) AS n FROM codes WHERE disabled = 0 AND fail_count < 2 AND priority_until > ?")
    .bind(now).first();
  const dayStart = now - 24 * 3600000;
  const todaySuccess = await db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'success' AND created_at >= ?")
    .bind(dayStart).first();
  const todaySubmitted = await db
    .prepare("SELECT COUNT(*) AS n FROM codes WHERE created_at >= ?").bind(dayStart).first();
  const recent = await db
    .prepare(
      "SELECT c.code AS code, e.created_at AS at FROM events e JOIN codes c ON c.id = e.code_id " +
        "WHERE e.type = 'success' ORDER BY e.created_at DESC LIMIT 8"
    )
    .all();
  const activity = await db
    .prepare(
      "SELECT c.code AS code, e.type AS type, e.created_at AS at FROM events e JOIN codes c ON c.id = e.code_id " +
        "ORDER BY e.created_at DESC LIMIT 10"
    )
    .all();
  const fbTotal = success.n + fail.n;
  return {
    available: avail.n,
    submitted_total: total.n,
    success_total: success.n,
    fail_total: fail.n,
    claim_total: claims.n,
    priority_active: priority.n,
    success_rate: fbTotal ? Math.round((success.n / fbTotal) * 100) : null,
    today_success: todaySuccess.n,
    today_submitted: todaySubmitted.n,
    online: true,
    recent: (recent.results || []).map((r) => ({ masked: mask(r.code), at: r.at })),
    activity: (activity.results || []).map((r) => ({ masked: mask(r.code), type: r.type, at: r.at })),
  };
}

function queueScore(c, now) {
  let w = 1;
  if (c.priority_until && c.priority_until > now) w += 10;
  if (now - c.created_at < 48 * 3600000) w += 2;
  if (c.success_count > 0 && c.fail_count === 0) w += 2;
  if (c.claim_count === 0) w += 1;
  return w;
}
function queueStatus(c, now) {
  if (c.disabled || c.fail_count >= 2) return "已下架";
  if (c.priority_until && c.priority_until > now) return "优先曝光中";
  if (c.success_count > 0 && c.fail_count === 0) return "已验证活码";
  if (now - c.created_at < 48 * 3600000) return "新鲜码";
  return "排队中";
}
async function queueRows(db) {
  const rows = await db
    .prepare(
      "SELECT id, code, success_count, fail_count, claim_count, created_at, last_claimed_at, disabled, priority_until " +
        "FROM codes ORDER BY created_at DESC LIMIT 1000"
    )
    .all();
  const now = Date.now();
  const all = rows.results || [];
  const live = all.filter((c) => !c.disabled && c.fail_count < 2);
  live.sort((a, b) => queueScore(b, now) - queueScore(a, now) || b.created_at - a.created_at);
  const pos = new Map(live.map((c, i) => [c.id, i + 1]));
  return { all, live, pos, now };
}
function publicQueueItem(c, position, now) {
  return {
    position: position || null,
    masked: mask(c.code),
    status: queueStatus(c, now),
    priority_until: c.priority_until && c.priority_until > now ? c.priority_until : null,
    priority_minutes_left: c.priority_until && c.priority_until > now
      ? Math.ceil((c.priority_until - now) / 60000) : 0,
    success_count: c.success_count,
    fail_count: c.fail_count,
    claim_count: c.claim_count,
    created_at: c.created_at,
    last_claimed_at: c.last_claimed_at || null,
  };
}
async function queue(db) {
  const { live, pos, now } = await queueRows(db);
  return {
    total: live.length,
    priority_active: live.filter((c) => c.priority_until && c.priority_until > now).length,
    queue: live.slice(0, 100).map((c) => publicQueueItem(c, pos.get(c.id), now)),
  };
}
async function queueLookup(db, text) {
  const code = extractCode(text);
  if (!validCode(code)) return { error: "没认出邀请码，检查一下是不是 6 位字母数字" };
  const { all, pos, now } = await queueRows(db);
  const found = all.find((c) => c.code === code);
  if (!found) return { found: false, masked: mask(code) };
  return { found: true, total: pos.size, ...publicQueueItem(found, pos.get(found.id), now) };
}

async function claim(db) {
  const rows = await db
    .prepare(
      "SELECT id, code, success_count, fail_count, claim_count, created_at, priority_until FROM codes " +
        "WHERE disabled = 0 AND fail_count < 2 ORDER BY created_at DESC LIMIT 500"
    )
    .all();
  const list = rows.results || [];
  if (!list.length) return null;
  const now = Date.now();
  // 三桶加权：新鲜码、已验证活码、存量码都轮得到，不让老码沉底也不让新码被秒抢光
  const weighted = list.map((c) => {
    const w = queueScore(c, now);
    return { c, w };
  });
  let pick = weighted[0].c;
  let r = Math.random() * weighted.reduce((s, x) => s + x.w, 0);
  for (const x of weighted) {
    r -= x.w;
    if (r <= 0) { pick = x.c; break; }
  }
  const token = crypto.randomUUID() + crypto.randomUUID();
  const tokenHash = await sha256Hex(token);
  await db
    .prepare("UPDATE codes SET claim_count = claim_count + 1, last_claimed_at = ? WHERE id = ?")
    .bind(now, pick.id)
    .run();
  await db
    .prepare("INSERT INTO claims (token_hash, code_id, created_at, feedback) VALUES (?, ?, ?, NULL)")
    .bind(tokenHash, pick.id, now)
    .run();
  return { code: pick.code, masked: mask(pick.code), claim_token: token, priority: !!(pick.priority_until && pick.priority_until > now) };
}

async function submit(db, text, priorityToken) {
  const code = extractCode(text);
  if (!validCode(code)) return { error: "没认出邀请码，检查一下是不是 6 位字母数字" };
  const now = Date.now();
  let priorityUntil = null;
  if (priorityToken) {
    const th = await sha256Hex(String(priorityToken));
    const grant = await db
      .prepare("SELECT token_hash FROM priority_grants WHERE token_hash = ? AND used = 0 AND expires_at > ?")
      .bind(th, now).first();
    if (grant) {
      priorityUntil = now + 6 * 3600000;
      await db.prepare("UPDATE priority_grants SET used = 1 WHERE token_hash = ?").bind(th).run();
    }
  }
  const res = await db
    .prepare(
      "INSERT INTO codes (code, success_count, fail_count, claim_count, created_at, disabled, priority_until) " +
        "VALUES (?, 0, 0, 0, ?, 0, ?) ON CONFLICT(code) DO NOTHING"
    )
    .bind(code, now, priorityUntil)
    .run();
  const inserted = res.meta && res.meta.changes > 0;
  if (!inserted && priorityUntil) {
    // 码已在池里：优先券照样生效，刷新它的优先曝光
    await db.prepare("UPDATE codes SET priority_until = ?, disabled = 0, fail_count = 0 WHERE code = ?")
      .bind(priorityUntil, code).run();
  }
  if (inserted) {
    const row = await db.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
    if (row) await db.prepare("INSERT INTO events (type, code_id, created_at) VALUES ('submit', ?, ?)").bind(row.id, now).run();
  }
  const { pos } = await queueRows(db);
  const row2 = await db.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
  return {
    ok: true, masked: mask(code), duplicate: !inserted,
    priority_until: priorityUntil, position: row2 ? pos.get(row2.id) || null : null, total: pos.size,
  };
}

async function feedback(db, token, result) {
  if (!["success", "fail", "return"].includes(result)) return { error: "反馈类型不对" };
  const tokenHash = await sha256Hex(String(token || ""));
  const row = await db
    .prepare("SELECT code_id, feedback FROM claims WHERE token_hash = ?")
    .bind(tokenHash)
    .first();
  if (!row) return { error: "反馈令牌无效" };
  if (row.feedback) return { error: "已经反馈过了" };
  const now = Date.now();
  await db
    .prepare("UPDATE claims SET feedback = ? WHERE token_hash = ?")
    .bind(result, tokenHash)
    .run();
  if (result === "success") {
    await db.prepare("UPDATE codes SET success_count = success_count + 1 WHERE id = ?").bind(row.code_id).run();
    await db.prepare("INSERT INTO events (type, code_id, created_at) VALUES ('success', ?, ?)").bind(row.code_id, now).run();
  } else if (result === "fail") {
    // 失败满 2 次自动下架，避免后面的人反复踩坑
    await db
      .prepare(
        "UPDATE codes SET fail_count = fail_count + 1, " +
          "disabled = CASE WHEN fail_count + 1 >= 2 THEN 1 ELSE disabled END WHERE id = ?"
      )
      .bind(row.code_id)
      .run();
    await db.prepare("INSERT INTO events (type, code_id, created_at) VALUES ('fail', ?, ?)").bind(row.code_id, now).run();
  }
  let priorityToken = null;
  if (result === "success" || result === "fail") {
    priorityToken = crypto.randomUUID() + crypto.randomUUID();
    await db.prepare(
      "INSERT INTO priority_grants (token_hash, created_at, expires_at, used) VALUES (?, ?, ?, 0)"
    ).bind(await sha256Hex(priorityToken), now, now + 24 * 3600000).run();
  }
  return { ok: true, priority_token: priorityToken, priority_hours: priorityToken ? 6 : 0 };
}

function isAdmin(req, env) {
  const given = req.headers.get("x-admin-token") || "";
  return !!env.ADMIN_TOKEN && given.length === env.ADMIN_TOKEN.length && given === env.ADMIN_TOKEN;
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (!env.DB) return json({ error: "后端数据库未绑定" }, 500, origin);
    const db = env.DB;
    try {
      await ensureSchema(db);
      if (path === "/" || path === "/api/health") return json({ ok: true, service: "muse-pool-api" }, 200, origin);
      if (path === "/api/stats" && req.method === "GET") return json(await stats(db), 200, origin);
      if (path === "/api/queue" && req.method === "GET") return json(await queue(db), 200, origin);
      if (path === "/api/queue/lookup" && req.method === "POST") {
        if (!(await rateLimit(db, req, "lookup", 30))) return json({ error: "查太勤了，过一小时再来" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const out = await queueLookup(db, body.text);
        return json(out, out.error ? 400 : 200, origin);
      }

      if (path === "/api/claim" && req.method === "POST") {
        if (!(await rateLimit(db, req, "claim", 10))) return json({ error: "领太勤了，过一小时再来" }, 429, origin);
        const got = await claim(db);
        if (!got) return json({ error: "池子暂时空了，晚点再来看看" }, 404, origin);
        return json(got, 200, origin);
      }

      if (path === "/api/submit" && req.method === "POST") {
        if (!(await rateLimit(db, req, "submit", 5))) return json({ error: "放码太勤了，过一小时再来" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        if (body.website) return json({ ok: true }, 200, origin); // 蜜罐字段，机器人填了就假装成功
        const out = await submit(db, body.text, body.priority_token);
        return json(out, out.error ? 400 : 200, origin);
      }

      if (path === "/api/feedback" && req.method === "POST") {
        if (!(await rateLimit(db, req, "feedback", 20))) return json({ error: "反馈太勤了" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const out = await feedback(db, body.claim_token, body.result);
        return json(out, out.error ? 400 : 200, origin);
      }

      if (path.startsWith("/api/admin/")) {
        if (!isAdmin(req, env)) return json({ error: "池主口令不对" }, 401, origin);
        if (path === "/api/admin/seed" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          const codes = Array.isArray(body.codes) ? body.codes : [];
          let added = 0, dup = 0, bad = 0;
          for (const raw of codes.slice(0, 200)) {
            const code = extractCode(raw);
            if (!validCode(code)) { bad++; continue; }
            const out = await submit(db, code);
            if (out.duplicate) dup++; else added++;
          }
          return json({ ok: true, added, duplicate: dup, invalid: bad }, 200, origin);
        }
        if (path === "/api/admin/codes" && req.method === "GET") {
          const rows = await db
            .prepare(
              "SELECT id, code, success_count, fail_count, claim_count, created_at, disabled, priority_until FROM codes ORDER BY created_at DESC LIMIT 500"
            )
            .all();
          return json(
            { codes: (rows.results || []).map((c) => ({ ...c, code: undefined, masked: mask(c.code) })) },
            200, origin
          );
        }
        if (path === "/api/admin/priority" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          const hours = Math.min(72, Math.max(0, Number(body.hours) || 0));
          const until = hours > 0 ? Date.now() + hours * 3600000 : null;
          await db.prepare("UPDATE codes SET priority_until = ? WHERE id = ?").bind(until, body.id).run();
          return json({ ok: true, priority_until: until }, 200, origin);
        }
        if (path === "/api/admin/toggle" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          await db.prepare("UPDATE codes SET disabled = ? WHERE id = ?").bind(body.disabled ? 1 : 0, body.id).run();
          return json({ ok: true }, 200, origin);
        }
      }
      return json({ error: "接口不存在" }, 404, origin);
    } catch (e) {
      return json({ error: "服务器出错，稍后再试" }, 500, origin);
    }
  },
};
