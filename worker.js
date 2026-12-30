// Muse 邀请码共享池 API — Cloudflare Worker + D1/Turso（DB_BACKEND 开关，默认 D1）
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
// 留人三功能（2026-12-29）：
//   反馈解锁：基础领码不锁、免费直达；领码回反馈（成功/失效）解锁转盘加抽 1 次和「我的排名」展示。
//     加抽绑定具体领码记录，每码只触发一次，每天最多加 1 次，防自刷自兑。
//   每日转盘：每天 1 次基础抽，当天领码回反馈（成功/失效）再加 1 次；免费抽不卖次数，
//     概率与每日名额公示（GET /api/wheel/status），奖品是池主在管理后台配置的保证码
//     （码值只存数据库 settings，不写进代码），中奖限时 2 小时领取，过期名额回池。
//   贡献排行榜：放码可填昵称，按成功反馈数与有效放码数排名，失效下架的码不计分。
//   GET  /api/leaderboard      贡献排行榜（公开）
//   GET  /api/wheel/status     转盘公示：概率/每日名额/今日已中/剩余/我的次数（带 device_id 查询参数）
//   POST /api/wheel/spin       抽奖 {device_id}
//   POST /api/wheel/claim      领取中奖保证码 {prize_token}
//   GET/POST /api/admin/wheel-config  池主配置保证码/额度/每日名额/中奖率，需 x-admin-token

const ALLOWED_ORIGINS = [
  "https://dashusu.github.io",
  "https://dashusu.dpdns.org",
  "https://www.dashusu.dpdns.org",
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

// 读接口内存缓存：D1 免费额度按行读取计费，首页每次刷新 stats+queue+排行榜+转盘
// 全表扫多遍会把每日行读取额度打满（2026-12-29 凌晨实测全站 500，health 正常）。
// 公开读接口缓存 5 分钟，写操作不清缓存（2026-12-29 额度二次刷爆后改：
// 写操作频繁时清缓存等于没缓存，每个访客扫全表把 D1 免费行读取打满。
// 统计数字最多延迟 5 分钟，领码/放码本身走实时查询不受影响）。
const readCache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = readCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  readCache.set(key, { at: Date.now(), value });
  return value;
}
function bustCache() { /* 不再清缓存，见上 */ }


// ---- Turso/libSQL 适配层（2026-12-29 迁移准备，未部署）----
// 把 Turso HTTP API（POST /v2/pipeline）包装成 D1 的 prepare/bind/first/all/run 接口，
// 业务代码一行不用改。开关：env.DB_BACKEND === "turso" 时走 Turso，否则走原 D1（回滚）。
// 密钥只从环境变量读：TURSO_DATABASE_URL（libsql:// 或 https:// 均可）、TURSO_AUTH_TOKEN。
function tursoValue(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "boolean") return { type: "integer", value: v ? "1" : "0" };
  if (typeof v === "number") {
    return Number.isInteger(v)
      ? { type: "integer", value: String(v) }
      : { type: "float", value: v };
  }
  return { type: "text", value: String(v) };
}
function fromTursoValue(v) {
  if (!v || v.type === "null") return null;
  if (v.type === "integer") return Number(v.value);
  if (v.type === "float") return Number(v.value);
  return v.value;
}
function makeTursoDb(env) {
  const base = String(env.TURSO_DATABASE_URL || "")
    .replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
  const token = env.TURSO_AUTH_TOKEN || "";
  async function execute(sql, args) {
    const stmt = { sql };
    if (args && args.length) stmt.args = args.map(tursoValue);
    const res = await fetch(base + "/v2/pipeline", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ requests: [
        { type: "execute", stmt },
        { type: "close" },
      ] }),
    });
    if (!res.ok) throw new Error("turso http " + res.status);
    const data = await res.json();
    const first = (data.results || [])[0];
    if (!first || first.type === "error") {
      throw new Error("turso: " + ((first && first.error && first.error.message) || "unknown"));
    }
    const result = first.response.result;
    const cols = (result.cols || []).map((c) => c.name);
    const rows = (result.rows || []).map((r) => {
      const obj = {};
      cols.forEach((name, i) => { obj[name] = fromTursoValue(r[i]); });
      return obj;
    });
    return { rows, changes: result.affected_row_count || 0,
             lastRowId: result.last_insert_rowid ? Number(result.last_insert_rowid) : null };
  }
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() { const r = await execute(sql, args); return r.rows[0] || null; },
        async all() { const r = await execute(sql, args); return { results: r.rows }; },
        async run() {
          const r = await execute(sql, args);
          return { meta: { changes: r.changes, last_row_id: r.lastRowId } };
        },
      };
      return stmt;
    },
  };
}
async function tursoBatch(env, stmts) {
  const base = String(env.TURSO_DATABASE_URL || "").replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
  for (let i = 0; i < stmts.length; i += 20) {
    const chunk = stmts.slice(i, i + 20);
    const requests = chunk.map((st) => {
      const stmt = { sql: st.sql };
      if (st.args && st.args.length) stmt.args = st.args.map(tursoValue);
      return { type: "execute", stmt };
    });
    requests.push({ type: "close" });
    const res = await fetch(base + "/v2/pipeline", {
      method: "POST",
      headers: { Authorization: "Bearer " + (env.TURSO_AUTH_TOKEN || ""), "Content-Type": "application/json" },
      body: JSON.stringify({ requests }),
    });
    if (!res.ok) throw new Error("turso http " + res.status);
    const data = await res.json();
    for (const r of data.results || []) {
      if (r && r.type === "error") throw new Error("turso: " + ((r.error && r.error.message) || "unknown"));
    }
  }
}
function pickDb(env) {
  if (env.DB_BACKEND === "turso") {
    if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return null;
    return makeTursoDb(env);
  }
  return env.DB || null;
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
  if (!names.includes("nickname")) {
    await db.prepare("ALTER TABLE codes ADD COLUMN nickname TEXT").run();
  }
  const claimCols = await db.prepare("PRAGMA table_info(claims)").all();
  const claimNames = (claimCols.results || []).map((c) => c.name);
  for (const [col, type] of [["device_hash", "TEXT"], ["ip_hash", "TEXT"], ["feedback_at", "INTEGER"]]) {
    if (!claimNames.includes(col)) {
      await db.prepare("ALTER TABLE claims ADD COLUMN " + col + " " + type).run();
    }
  }
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS wheel_spins (" +
    "id INTEGER PRIMARY KEY AUTOINCREMENT, device_hash TEXT, ip_hash TEXT, day TEXT NOT NULL, " +
    "kind TEXT NOT NULL, won INTEGER NOT NULL DEFAULT 0, prize_token_hash TEXT, " +
    "created_at INTEGER NOT NULL, expires_at INTEGER, claimed_at INTEGER, " +
    "source_claim_hash TEXT, redeem_result TEXT)"
  ).run();
  const spinCols = await db.prepare("PRAGMA table_info(wheel_spins)").all();
  const spinNames = (spinCols.results || []).map((c) => c.name);
  for (const col of ["source_claim_hash", "redeem_result"]) {
    if (!spinNames.includes(col)) {
      await db.prepare("ALTER TABLE wheel_spins ADD COLUMN " + col + " TEXT").run();
    }
  }
  // 索引：聚合/排序走索引少扫行，省 D1 行读取额度
  for (const sql of [
    "CREATE INDEX IF NOT EXISTS idx_codes_live ON codes (disabled, fail_count, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_events_time ON events (created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_events_type_time ON events (type, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_claims_feedback ON claims (feedback, feedback_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_wheel_day ON wheel_spins (day, won)",
    "CREATE INDEX IF NOT EXISTS idx_claims_device ON claims (device_hash, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_claims_ip ON claims (ip_hash, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_wheel_device ON wheel_spins (device_hash, day)",
    "CREATE INDEX IF NOT EXISTS idx_wheel_ip ON wheel_spins (ip_hash, day)",
  ]) {
    try { await db.prepare(sql).run(); } catch (e) { /* 索引建不上不挡服务 */ }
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
  // 偶尔清掉两小时前的限流记录，避免表无限长（每次都删会扫表费额度）
  if (Math.random() < 0.02) {
    await db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(windowStart - 2).run();
  }
  return true;
}

function clientIp(req) {
  return req.headers.get("cf-connecting-ip") || "unknown";
}
async function deviceKey(req, deviceId) {
  const deviceHash = deviceId ? await sha256Hex("device|" + String(deviceId).slice(0, 128)) : null;
  const ipHash = await sha256Hex("ip|" + clientIp(req));
  return { deviceHash, ipHash };
}
// 北京时间日期字符串，转盘按天重置
function beijingDay(ts) {
  return new Date((ts || Date.now()) + 8 * 3600000).toISOString().slice(0, 10);
}
function beijingDayStart(day) {
  return Date.parse(day + "T00:00:00Z") - 8 * 3600000;
}
async function getSetting(db, key, fallback) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : fallback;
}
async function setSetting(db, key, value) {
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(key, String(value)).run();
}
async function wheelConfig(db) {
  const quota = Math.max(0, Math.min(1000, parseInt(await getSetting(db, "wheel_daily_quota", "20"), 10) || 0));
  const rate = Math.max(0, Math.min(100, Number(await getSetting(db, "wheel_win_rate", "10")) || 0));
  const uses = Math.max(0, parseInt(await getSetting(db, "guaranteed_uses", "0"), 10) || 0);
  const code = await getSetting(db, "guaranteed_code", "");
  return { daily_quota: quota, win_rate_percent: rate, guaranteed_uses: uses, guaranteed_code: code };
}
// 反馈解锁：48 小时内有未反馈的领码记录（同设备或同 IP）就拦住
async function pendingFeedback(db, deviceHash, ipHash) {
  const since = Date.now() - 48 * 3600000;
  const row = await db.prepare(
    "SELECT c.code AS code, cl.created_at AS at FROM claims cl JOIN codes c ON c.id = cl.code_id " +
    "WHERE cl.feedback IS NULL AND cl.created_at >= ? AND " +
    "((? IS NOT NULL AND cl.device_hash = ?) OR cl.ip_hash = ?) ORDER BY cl.created_at DESC LIMIT 1"
  ).bind(since, deviceHash, deviceHash, ipHash).first();
  return row ? { masked: mask(row.code), claimed_at: row.at } : null;
}
const NEED_FEEDBACK_MSG = "领码不受影响。回来反馈兑换结果，还能解锁转盘加抽 1 次和我的排名展示。";

async function stats(db) {
  return cached("stats", 300000, async () => {
    const now = Date.now();
    const dayStart = now - 24 * 3600000;
    // 单次扫描聚合，别每项指标各扫一遍全表（D1 行读取额度）
    const c = await db.prepare(
      "SELECT COUNT(*) AS total, " +
      "COALESCE(SUM(CASE WHEN disabled = 0 AND fail_count < 2 THEN 1 ELSE 0 END),0) AS avail, " +
      "COALESCE(SUM(CASE WHEN disabled = 0 AND fail_count < 2 AND priority_until > ? THEN 1 ELSE 0 END),0) AS priority, " +
      "COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END),0) AS today_submitted, " +
      "COALESCE(SUM(claim_count),0) AS claim_total FROM codes"
    ).bind(now, dayStart).first();
    const e = await db.prepare(
      "SELECT COALESCE(SUM(CASE WHEN type = 'success' THEN 1 ELSE 0 END),0) AS success, " +
      "COALESCE(SUM(CASE WHEN type = 'fail' THEN 1 ELSE 0 END),0) AS fail, " +
      "COALESCE(SUM(CASE WHEN type = 'success' AND created_at >= ? THEN 1 ELSE 0 END),0) AS today_success FROM events"
    ).bind(dayStart).first();
    const activity = await db.prepare(
      "SELECT c.code AS code, e.type AS type, e.created_at AS at FROM events e JOIN codes c ON c.id = e.code_id " +
      "ORDER BY e.created_at DESC LIMIT 30"
    ).all();
    const acts = activity.results || [];
    const fbTotal = e.success + e.fail;
    return {
      available: c.avail,
      submitted_total: c.total,
      success_total: e.success,
      fail_total: e.fail,
      claim_total: c.claim_total,
      priority_active: c.priority,
      success_rate: fbTotal ? Math.round((e.success / fbTotal) * 100) : null,
      today_success: e.today_success,
      today_submitted: c.today_submitted,
      online: true,
      wheel: await wheelPublic(db),
      recent: acts.filter((r) => r.type === "success").slice(0, 8)
        .map((r) => ({ masked: mask(r.code), at: r.at })),
      activity: acts.slice(0, 10).map((r) => ({ masked: mask(r.code), type: r.type, at: r.at })),
    };
  });
}

function queueScore(c, now) {
  // 人性化轮换（2026-12-29 William 拍板）：新码保底曝光、久未被领的码往前提，
  // 老码被领多次后权重回落轮换，不长期霸榜；反馈成功仍加分保成功率。
  let w = 1;
  if (c.priority_until && c.priority_until > now) w += 10;
  const ageH = (now - c.created_at) / 3600000;
  if (ageH < 48) w += 4; // 新码保底：48 小时内强曝光
  else if (ageH < 24 * 7) w += 2;
  if (c.claim_count === 0) w += 3; // 从没被领过优先给机会
  else if (c.claim_count <= 2) w += 1;
  else w -= Math.min(2, (c.claim_count - 2) * 0.3); // 被领多次轮换回落
  const idleH = c.last_claimed_at ? (now - c.last_claimed_at) / 3600000 : ageH;
  if (idleH > 72) w += 2; // 久未被领往前提
  else if (idleH > 24) w += 1;
  if (c.success_count > 0 && c.fail_count === 0) w += 2;
  return Math.max(0.2, w);
}
function queueStatus(c, now) {
  if (c.disabled || c.fail_count >= 2) return "已下架";
  if (c.priority_until && c.priority_until > now) return "优先曝光中";
  if (c.success_count > 0 && c.fail_count === 0) return "已验证活码";
  if (now - c.created_at < 48 * 3600000) return "新鲜码";
  return "排队中";
}
async function queueRows(db) {
  return cached("queueRows", 300000, () => queueRowsFresh(db));
}
async function queueRowsFresh(db) {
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
  return cached("queue", 300000, async () => {
  const { live, pos, now } = await queueRows(db);
  return {
    total: live.length,
    priority_active: live.filter((c) => c.priority_until && c.priority_until > now).length,
    queue: live.slice(0, 66).map((c) => publicQueueItem(c, pos.get(c.id), now)),
  };
  });
}
async function queueLookup(db, text) {
  const code = extractCode(text);
  if (!validCode(code)) return { error: "没认出邀请码，检查一下是不是 6 位字母数字" };
  const { all, pos, now } = await queueRows(db);
  const found = all.find((c) => c.code === code);
  if (!found) return { found: false, masked: mask(code) };
  return { found: true, total: pos.size, ...publicQueueItem(found, pos.get(found.id), now) };
}

async function claim(db, deviceHash, ipHash) {
  const rows = await db
    .prepare(
      "SELECT id, code, success_count, fail_count, claim_count, created_at, last_claimed_at, priority_until FROM codes " +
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
    .prepare("INSERT INTO claims (token_hash, code_id, created_at, feedback, device_hash, ip_hash) VALUES (?, ?, ?, NULL, ?, ?)")
    .bind(tokenHash, pick.id, now, deviceHash, ipHash)
    .run();
  return { code: pick.code, masked: mask(pick.code), claim_token: token, priority: !!(pick.priority_until && pick.priority_until > now) };
}

function cleanNickname(n) {
  const t = String(n || "").replace(/[<>&"'\\]/g, "").trim().slice(0, 20);
  return t || null;
}
async function submit(db, text, priorityToken, nickname) {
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
      "INSERT INTO codes (code, success_count, fail_count, claim_count, created_at, disabled, priority_until, nickname) " +
        "VALUES (?, 0, 0, 0, ?, 0, ?, ?) ON CONFLICT(code) DO NOTHING"
    )
    .bind(code, now, priorityUntil, cleanNickname(nickname))
    .run();
  const inserted = res.meta && res.meta.changes > 0;
  if (!inserted && priorityUntil) {
    // 码已在池里：优先券照样生效，刷新它的优先曝光
    await db.prepare("UPDATE codes SET priority_until = ?, disabled = 0, fail_count = 0 WHERE code = ?")
      .bind(priorityUntil, code).run();
  }
  const nick = cleanNickname(nickname);
  if (!inserted && nick) {
    await db.prepare("UPDATE codes SET nickname = ? WHERE code = ? AND (nickname IS NULL OR nickname = '')")
      .bind(nick, code).run();
  }
  if (inserted) {
    const row = await db.prepare("SELECT id FROM codes WHERE code = ?").bind(code).first();
    if (row) await db.prepare("INSERT INTO events (type, code_id, created_at) VALUES ('submit', ?, ?)").bind(row.id, now).run();
  }
  // 不再为报排队位置扫全表（省 D1 行读取）；位置在排队区/查询里看，缓存最多延迟 5 分钟
  return {
    ok: true, masked: mask(code), duplicate: !inserted,
    priority_until: priorityUntil, position: null, total: null,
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
    .prepare("UPDATE claims SET feedback = ?, feedback_at = ? WHERE token_hash = ?")
    .bind(result, now, tokenHash)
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

async function leaderboard(db) {
  return cached("leaderboard", 300000, () => leaderboardFresh(db));
}
async function leaderboardFresh(db) {
  // 只算有效码：已下架/失败满2次的不计分，假码刷榜无效。分数 = 成功反馈*3 + 有效放码数
  const rows = await db.prepare(
    "SELECT nickname, COUNT(*) AS codes, COALESCE(SUM(success_count),0) AS success, " +
    "COALESCE(SUM(claim_count),0) AS claims FROM codes " +
    "WHERE nickname IS NOT NULL AND nickname != '' AND disabled = 0 AND fail_count < 2 " +
    "GROUP BY nickname ORDER BY (COALESCE(SUM(success_count),0) * 3 + COUNT(*)) DESC, success DESC, codes DESC LIMIT 20"
  ).all();
  return {
    leaders: (rows.results || []).map((r, i) => ({
      rank: i + 1, nickname: r.nickname, codes: r.codes, success: r.success,
      claims: r.claims, score: r.success * 3 + r.codes,
    })),
    rule: "分数 = 成功反馈×3 + 有效放码数；失效下架的码不计分",
  };
}

async function wheelWinsToday(db, day) {
  const now = Date.now();
  // 已领取 + 未过期未领取的预留都占名额；过期未领的名额回池
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM wheel_spins WHERE day = ? AND won = 1 AND (claimed_at IS NOT NULL OR expires_at > ?)"
  ).bind(day, now).first();
  return row.n;
}

// ---- 小元邀请码池（2026-12-30 占位，独立表 xy_codes/xy_claims）----
async function xyEnsure(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS xy_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE NOT NULL, claim_count INTEGER DEFAULT 0, success_count INTEGER DEFAULT 0, fail_count INTEGER DEFAULT 0, disabled INTEGER DEFAULT 0, created_at INTEGER)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS xy_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, code_id INTEGER, token TEXT UNIQUE, result TEXT, created_at INTEGER)").run();
  // 小元真码是 5 位（2026-12-30 William 实测），不是 5 位的一律停发
  await db.prepare("UPDATE xy_codes SET disabled=1 WHERE LENGTH(code)<>5").run();
}
function xyExtract(text) {
  const t = String(text || "").trim();
  const m = t.match(/[A-Za-z0-9]{5}/g) || [];
  // 只认刚好 5 位的码；整段是 6 位以上连写的不要截断冒充
  const exact = m.filter(x => !new RegExp("[A-Za-z0-9]" + x + "|" + x + "[A-Za-z0-9]").test(t));
  return exact[0] || null;
}
async function xyStats(db) {
  await xyEnsure(db);
  const r = await db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN disabled=0 AND fail_count<2 THEN 1 ELSE 0 END) AS available, SUM(claim_count) AS claims, SUM(success_count) AS success, SUM(fail_count) AS fail FROM xy_codes").first();
  return { available: r.available||0, submitted_total: r.total||0, claim_total: r.claims||0, success_total: r.success||0, fail_total: r.fail||0 };
}
async function xyClaim(db) {
  await xyEnsure(db);
  const rows = (await db.prepare("SELECT * FROM xy_codes WHERE disabled=0 AND fail_count<2 ORDER BY claim_count ASC, created_at ASC LIMIT 20").all()).results || [];
  if (!rows.length) return { error: "池子暂时没码，有码的朋友放一个进来帮下一个人", status: 404 };
  const pick = rows[Math.floor(Math.random()*rows.length)];
  const token = crypto.randomUUID();
  await db.prepare("UPDATE xy_codes SET claim_count=claim_count+1 WHERE id=?").bind(pick.id).run();
  await db.prepare("INSERT INTO xy_claims (code_id, token, created_at) VALUES (?,?,?)").bind(pick.id, token, Date.now()).run();
  return { code: pick.code, claim_token: token };
}
async function xySubmit(db, text) {
  await xyEnsure(db);
  const code = xyExtract(text);
  if (!code) return { error: "没识别到邀请码，检查一下再放", status: 400 };
  const r = await db.prepare("INSERT OR IGNORE INTO xy_codes (code, created_at) VALUES (?,?)").bind(code, Date.now()).run();
  return { ok: true, added: !!(r.meta && r.meta.changes), masked: mask(code) };
}
async function xyFeedback(db, token, result) {
  await xyEnsure(db);
  const c = await db.prepare("SELECT * FROM xy_claims WHERE token=?").bind(token||"").first();
  if (!c) return { error: "反馈令牌无效", status: 400 };
  if (c.result) return { ok: true, already: true };
  await db.prepare("UPDATE xy_claims SET result=? WHERE id=?").bind(result, c.id).run();
  if (result === "success") await db.prepare("UPDATE xy_codes SET success_count=success_count+1 WHERE id=?").bind(c.code_id).run();
  if (result === "fail") await db.prepare("UPDATE xy_codes SET fail_count=fail_count+1 WHERE id=?").bind(c.code_id).run();
  return { ok: true };
}
async function xyQueue(db) {
  await xyEnsure(db);
  const rows = (await db.prepare("SELECT code, claim_count, success_count, fail_count, created_at FROM xy_codes WHERE disabled=0 AND fail_count<2 ORDER BY claim_count ASC, created_at ASC LIMIT 66").all()).results || [];
  const total = await db.prepare("SELECT COUNT(*) AS n FROM xy_codes WHERE disabled=0 AND fail_count<2").first();
  return { total: total.n, queue: rows.map((r,i)=>({ position:i+1, masked: mask(r.code), claim_count:r.claim_count, success_count:r.success_count, fail_count:r.fail_count })) };
}

// ---- 访问统计（2026-12-30 全套：两页访问/小元横幅点击/停留时长）----
async function trackEnsure(db){await db.prepare("CREATE TABLE IF NOT EXISTS analytics (id INTEGER PRIMARY KEY AUTOINCREMENT, page TEXT, event TEXT, dwell INTEGER DEFAULT 0, created_at INTEGER)").run();}
async function trackAdd(db,b){await trackEnsure(db);var page=["muse","xiaoyuan"].includes(b.page)?b.page:"muse";var ev=["visit","xy_click","dwell"].includes(b.event)?b.event:"visit";var dwell=Math.max(0,Math.min(3600,parseInt(b.dwell)||0));await db.prepare("INSERT INTO analytics (page,event,dwell,created_at) VALUES (?,?,?,?)").bind(page,ev,dwell,Date.now()).run();return{ok:true};}
async function trackStats(db){await trackEnsure(db);var start=beijingDayStart(beijingDay());async function q(sql,bind){var r=await db.prepare(sql).bind(...(bind||[])).first();return r?Object.values(r)[0]||0:0;}
return{muse_visits_today:await q("SELECT COUNT(*) FROM analytics WHERE page='muse' AND event='visit' AND created_at>=?",[start]),muse_visits_total:await q("SELECT COUNT(*) FROM analytics WHERE page='muse' AND event='visit'"),xiaoyuan_visits_today:await q("SELECT COUNT(*) FROM analytics WHERE page='xiaoyuan' AND event='visit' AND created_at>=?",[start]),xiaoyuan_visits_total:await q("SELECT COUNT(*) FROM analytics WHERE page='xiaoyuan' AND event='visit'"),xy_clicks_today:await q("SELECT COUNT(*) FROM analytics WHERE event='xy_click' AND created_at>=?",[start]),xy_clicks_total:await q("SELECT COUNT(*) FROM analytics WHERE event='xy_click'"),muse_dwell_avg_sec:Math.round(await q("SELECT AVG(dwell) FROM analytics WHERE page='muse' AND event='dwell' AND dwell>0")),xiaoyuan_dwell_avg_sec:Math.round(await q("SELECT AVG(dwell) FROM analytics WHERE page='xiaoyuan' AND event='dwell' AND dwell>0"))};}

async function wheelPublic(db) {
  return cached("wheelPublic", 60000, () => wheelPublicFresh(db));
}
async function wheelPublicFresh(db) {
  const cfg = await wheelConfig(db);
  const day = beijingDay();
  const wins = await wheelWinsToday(db, day);
  const remaining = Math.max(0, Math.min(cfg.daily_quota - wins, cfg.guaranteed_uses));
  return {
    daily_quota: cfg.daily_quota,
    win_rate_percent: cfg.win_rate_percent,
    wins_today: wins,
    remaining_today: remaining,
    guaranteed_available: !!(cfg.guaranteed_code && cfg.guaranteed_uses > 0),
    owner_code: cfg.guaranteed_uses > 0 ? cfg.guaranteed_code : null,
    owner_uses: cfg.guaranteed_uses,
    open: !!(cfg.guaranteed_code && remaining > 0 && cfg.win_rate_percent > 0),
    prize: "保证能兑的 10 亿词元邀请码（池主码）",
    rules: "每天 1 次基础抽，当天领码回反馈（成功/失效）再加 1 次；免费抽，不卖次数；中奖限时 2 小时领取，过期名额回池",
  };
}
async function wheelStatus(db, deviceHash, ipHash, internal) {
  const pub = await wheelPublic(db);
  const day = beijingDay();
  const spins = await db.prepare(
    "SELECT kind FROM wheel_spins WHERE day = ? AND ((? IS NOT NULL AND device_hash = ?) OR ip_hash = ?)"
  ).bind(day, deviceHash, deviceHash, ipHash).all();
  const kinds = (spins.results || []).map((r) => r.kind);
  const dayStart = beijingDayStart(day);
  // 加抽绑定具体领码：今天反馈过、且没被加抽用过的领码记录才算，每码只触发一次
  const fb = await db.prepare(
    "SELECT cl.token_hash AS th FROM claims cl WHERE cl.feedback IN ('success','fail') AND cl.feedback_at >= ? AND " +
    "((? IS NOT NULL AND cl.device_hash = ?) OR cl.ip_hash = ?) AND NOT EXISTS " +
    "(SELECT 1 FROM wheel_spins ws WHERE ws.source_claim_hash = cl.token_hash) ORDER BY cl.feedback_at DESC LIMIT 1"
  ).bind(dayStart, deviceHash, deviceHash, ipHash).first();
  const bonusEarned = !!fb;
  const bonusSource = fb ? fb.th : null;
  const baseLeft = kinds.includes("base") ? 0 : 1;
  const bonusLeft = bonusEarned && !kinds.includes("bonus") ? 1 : 0;
  const pending = await pendingFeedback(db, deviceHash, ipHash);
  return {
    ...pub,
    spins_left: baseLeft + bonusLeft,
    base_left: baseLeft,
    bonus_left: bonusLeft,
    bonus_earned: bonusEarned,
    bonus_source: internal ? bonusSource : undefined,
    leaderboard_unlocked: bonusEarned || kinds.length > 0,
    need_feedback: !!pending,
    pending_masked: pending ? pending.masked : null,
  };
}
async function wheelSpin(db, deviceHash, ipHash) {
  const st = await wheelStatus(db, deviceHash, ipHash, true);
  if (!st.open) return { error: st.guaranteed_available ? "今天保证码名额已抽完，明天再来" : "转盘奖品还没备好，池主配置保证码后开启", status: 409 };
  if (st.spins_left <= 0) return { error: st.bonus_earned ? "今天次数用完了，明天再来" : "今天基础抽已用完；领码回反馈可再抽 1 次", status: 409 };
  const kind = st.base_left > 0 ? "base" : "bonus";
  const sourceClaim = kind === "bonus" ? st.bonus_source : null;
  const cfg = await wheelConfig(db);
  const won = Math.random() * 100 < cfg.win_rate_percent ? 1 : 0;
  const now = Date.now();
  const day = beijingDay(now);
  let prizeToken = null, expiresAt = null;
  if (won) {
    // 再核一次名额，防并发超发
    const wins = await wheelWinsToday(db, day);
    if (wins >= cfg.daily_quota || cfg.guaranteed_uses <= 0) {
      await db.prepare(
        "INSERT INTO wheel_spins (device_hash, ip_hash, day, kind, won, created_at, source_claim_hash) VALUES (?, ?, ?, ?, 0, ?, ?)"
      ).bind(deviceHash, ipHash, day, kind, now, sourceClaim).run();
      return { ok: true, won: false, kind, message: "差一点，今天名额刚被抽完，明天再来" };
    }
    prizeToken = crypto.randomUUID() + crypto.randomUUID();
    expiresAt = now + 2 * 3600000;
  }
  await db.prepare(
    "INSERT INTO wheel_spins (device_hash, ip_hash, day, kind, won, prize_token_hash, created_at, expires_at, source_claim_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(deviceHash, ipHash, day, kind, won, prizeToken ? await sha256Hex(prizeToken) : null, now, expiresAt, sourceClaim).run();
  if (!won) return { ok: true, won: false, kind, message: "没中。领码回反馈还能再抽 1 次" };
  return {
    ok: true, won: true, kind, prize_token: prizeToken, expires_at: expiresAt,
    masked: mask(cfg.guaranteed_code),
    message: "中奖了！保证能兑的 10 亿词元邀请码，2 小时内点领取，过期名额回池",
  };
}
async function wheelClaim(db, prizeToken) {
  const th = await sha256Hex(String(prizeToken || ""));
  const row = await db.prepare(
    "SELECT id, expires_at, claimed_at FROM wheel_spins WHERE prize_token_hash = ? AND won = 1"
  ).bind(th).first();
  if (!row) return { error: "中奖令牌无效", status: 400 };
  if (row.claimed_at) return { error: "已经领取过了", status: 409 };
  if (row.expires_at <= Date.now()) return { error: "领取已过期，名额已回池，明天再抽", status: 410 };
  const cfg = await wheelConfig(db);
  if (!cfg.guaranteed_code || cfg.guaranteed_uses <= 0) return { error: "保证码额度已用完，联系池主", status: 409 };
  await db.prepare("UPDATE wheel_spins SET claimed_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
  await setSetting(db, "guaranteed_uses", cfg.guaranteed_uses - 1);
  return { ok: true, code: cfg.guaranteed_code, masked: mask(cfg.guaranteed_code) };
}

async function wheelFeedback(db, prizeToken, result) {
  if (!["success", "fail"].includes(result)) return { error: "反馈类型不对", status: 400 };
  const th = await sha256Hex(String(prizeToken || ""));
  const row = await db.prepare(
    "SELECT id, claimed_at, redeem_result FROM wheel_spins WHERE prize_token_hash = ? AND won = 1"
  ).bind(th).first();
  if (!row) return { error: "中奖令牌无效", status: 400 };
  if (!row.claimed_at) return { error: "先领取保证码再反馈兑换结果", status: 409 };
  if (row.redeem_result) return { error: "已经反馈过了", status: 409 };
  await db.prepare("UPDATE wheel_spins SET redeem_result = ? WHERE id = ?").bind(result, row.id).run();
  return { ok: true };
}
async function wheelLedger(db) {
  const day = beijingDay();
  const now = Date.now();
  const q = async (sql, binds) => (await db.prepare(sql).bind(...(binds || [])).first()).n;
  return {
    day,
    spins_today: await q("SELECT COUNT(*) AS n FROM wheel_spins WHERE day = ?", [day]),
    wins_today: await q("SELECT COUNT(*) AS n FROM wheel_spins WHERE day = ? AND won = 1", [day]),
    claimed_today: await q("SELECT COUNT(*) AS n FROM wheel_spins WHERE day = ? AND won = 1 AND claimed_at IS NOT NULL", [day]),
    expired_unclaimed: await q("SELECT COUNT(*) AS n FROM wheel_spins WHERE day = ? AND won = 1 AND claimed_at IS NULL AND expires_at <= ?", [day, now]),
    redeem_success: await q("SELECT COUNT(*) AS n FROM wheel_spins WHERE redeem_result = 'success'"),
    redeem_fail: await q("SELECT COUNT(*) AS n FROM wheel_spins WHERE redeem_result = 'fail'"),
  };
}

// ---- 服务器内复制 D1 -> Turso（2026-12-30 William 确认）----
// 池主口令触发，幂等可重复跑（INSERT OR REPLACE）；切换 DB_BACKEND 前跑最后一次。
// 只读 env.DB 写 Turso，不删源数据。rate_limits 不复制（临时限流记录）。
const MIGRATE_TABLES = {
  codes: ["id","code","success_count","fail_count","claim_count","created_at","last_claimed_at","disabled","priority_until","nickname"],
  claims: ["token_hash","code_id","created_at","feedback","device_hash","ip_hash","feedback_at"],
  events: ["id","type","code_id","created_at"],
  priority_grants: ["token_hash","created_at","expires_at","used"],
  settings: ["key","value"],
  wheel_spins: ["id","device_hash","ip_hash","day","kind","won","prize_token_hash","created_at","expires_at","claimed_at","source_claim_hash","redeem_result"],
};
const MIGRATE_DDL = [
  "CREATE TABLE IF NOT EXISTS codes (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, success_count INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0, claim_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_claimed_at INTEGER, disabled INTEGER NOT NULL DEFAULT 0, priority_until INTEGER, nickname TEXT)",
  "CREATE TABLE IF NOT EXISTS claims (token_hash TEXT PRIMARY KEY, code_id INTEGER NOT NULL, created_at INTEGER NOT NULL, feedback TEXT, device_hash TEXT, ip_hash TEXT, feedback_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, code_id INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS priority_grants (token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS wheel_spins (id INTEGER PRIMARY KEY AUTOINCREMENT, device_hash TEXT, ip_hash TEXT, day TEXT NOT NULL, kind TEXT NOT NULL, won INTEGER NOT NULL DEFAULT 0, prize_token_hash TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, claimed_at INTEGER, source_claim_hash TEXT, redeem_result TEXT)",
];
async function migrateToTurso(env) {
  if (!env.DB) throw new Error("D1 未绑定");
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw new Error("Turso 变量未配置");
  const src = env.DB, dst = makeTursoDb(env);
  // 免费版 Worker 单次子请求上限 50：全部语句打包进 pipeline，一批 20 条算 1 个子请求
  const stmts = MIGRATE_DDL.map((sql) => ({ sql }));
  const counts = {};
  for (const [table, cols] of Object.entries(MIGRATE_TABLES)) {
    const rows = (await src.prepare("SELECT " + cols.join(",") + " FROM " + table).all()).results || [];
    counts[table] = rows.length;
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100);
      const ph = chunk.map(() => "(" + cols.map(() => "?").join(",") + ")").join(",");
      const args = [];
      for (const r of chunk) for (const c of cols) args.push(r[c] === undefined ? null : r[c]);
      stmts.push({ sql: "INSERT OR REPLACE INTO " + table + " (" + cols.join(",") + ") VALUES " + ph, args });
    }
  }
  await tursoBatch(env, stmts);
  const report = {};
  for (const table of Object.keys(MIGRATE_TABLES)) {
    const n = await dst.prepare("SELECT COUNT(*) AS n FROM " + table).first();
    report[table] = { source: counts[table], turso: n ? n.n : null };
  }
  return report;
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
    const db = pickDb(env);
    if (!db) return json({ error: "后端数据库未绑定" }, 500, origin);
    try {
      await ensureSchema(db);
      if (path === "/" || path === "/api/health") return json({ ok: true, service: "muse-pool-api" }, 200, origin);
      if (path === "/api/stats" && req.method === "GET") return json(await stats(db), 200, origin);
      if (path === "/api/track" && req.method === "POST") { const b = await req.json().catch(()=>({})); return json(await trackAdd(db,b), 200, origin); }
      if (path === "/api/track/stats" && req.method === "GET") { if (!isAdmin(req, env)) return json({error:"需要池主口令"},401,origin); return json(await trackStats(db), 200, origin); }
      if (path === "/api/xy/stats" && req.method === "GET") return json(await xyStats(db), 200, origin);
      if (path === "/api/xy/queue" && req.method === "GET") return json(await xyQueue(db), 200, origin);
      if (path === "/api/xy/claim" && req.method === "POST") { const r = await xyClaim(db); return json(r, r.status||200, origin); }
      if (path === "/api/xy/submit" && req.method === "POST") { const b = await req.json().catch(()=>({})); const r = await xySubmit(db, b.text); return json(r, r.status||200, origin); }
      if (path === "/api/xy/feedback" && req.method === "POST") { const b = await req.json().catch(()=>({})); const r = await xyFeedback(db, b.claim_token, b.result); return json(r, r.status||200, origin); }
      if (path === "/api/queue" && req.method === "GET") return json(await queue(db), 200, origin);
      if (path === "/api/leaderboard" && req.method === "GET") return json(await leaderboard(db), 200, origin);
      if (path === "/api/wheel/status" && req.method === "GET") {
        const { deviceHash, ipHash } = await deviceKey(req, url.searchParams.get("device_id"));
        return json(await wheelStatus(db, deviceHash, ipHash), 200, origin);
      }
      if (path === "/api/wheel/spin" && req.method === "POST") {
        if (!(await rateLimit(db, req, "wheel", 10))) return json({ error: "抽太勤了，过一小时再来" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const { deviceHash, ipHash } = await deviceKey(req, body.device_id);
        const out = await wheelSpin(db, deviceHash, ipHash); bustCache();
        return json(out, out.error ? (out.status || 400) : 200, origin);
      }
      if (path === "/api/wheel/feedback" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const out = await wheelFeedback(db, body.prize_token, body.result);
        return json(out, out.error ? (out.status || 400) : 200, origin);
      }
      if (path === "/api/wheel/claim" && req.method === "POST") {
        if (!(await rateLimit(db, req, "wheelclaim", 10))) return json({ error: "领太勤了" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const out = await wheelClaim(db, body.prize_token); bustCache();
        return json(out, out.error ? (out.status || 400) : 200, origin);
      }
      if (path === "/api/queue/lookup" && req.method === "POST") {
        if (!(await rateLimit(db, req, "lookup", 30))) return json({ error: "查太勤了，过一小时再来" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const out = await queueLookup(db, body.text);
        return json(out, out.error ? 400 : 200, origin);
      }

      if (path === "/api/claim" && req.method === "POST") {
        if (!(await rateLimit(db, req, "claim", 10))) return json({ error: "领太勤了，过一小时再来" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const { deviceHash, ipHash } = await deviceKey(req, body.device_id);
        // 基础领码不锁：反馈解锁的是转盘加抽和我的排名，不是领码本身
        const got = await claim(db, deviceHash, ipHash); bustCache();
        if (!got) return json({ error: "池子暂时空了，晚点再来看看" }, 404, origin);
        return json(got, 200, origin);
      }

      if (path === "/api/submit" && req.method === "POST") {
        if (!(await rateLimit(db, req, "submit", 5))) return json({ error: "放码太勤了，过一小时再来" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        if (body.website) return json({ ok: true }, 200, origin); // 蜜罐字段，机器人填了就假装成功
        const out = await submit(db, body.text, body.priority_token, body.nickname); bustCache();
        return json(out, out.error ? 400 : 200, origin);
      }

      if (path === "/api/feedback" && req.method === "POST") {
        if (!(await rateLimit(db, req, "feedback", 20))) return json({ error: "反馈太勤了" }, 429, origin);
        const body = await req.json().catch(() => ({}));
        const out = await feedback(db, body.claim_token, body.result); bustCache();
        return json(out, out.error ? 400 : 200, origin);
      }

      if (path.startsWith("/api/admin/")) {
        if (!isAdmin(req, env)) return json({ error: "池主口令不对" }, 401, origin);
        if (path === "/api/admin/migrate-turso" && req.method === "POST") {
          try {
            const report = await migrateToTurso(env);
            return json({ ok: true, report }, 200, origin);
          } catch (e) {
            return json({ error: "复制失败：" + (e && e.message ? e.message : String(e)) }, 500, origin);
          }
        }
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
        if (path === "/api/admin/wheel-config" && req.method === "GET") {
          const cfg = await wheelConfig(db);
          return json({
            daily_quota: cfg.daily_quota, win_rate_percent: cfg.win_rate_percent,
            guaranteed_uses: cfg.guaranteed_uses,
            guaranteed_masked: cfg.guaranteed_code ? mask(cfg.guaranteed_code) : null,
            wheel: await wheelPublic(db),
            ledger: await wheelLedger(db),
          }, 200, origin);
        }
        if (path === "/api/admin/wheel-config" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          if (body.guaranteed_code != null && String(body.guaranteed_code).trim() !== "") {
            const code = extractCode(body.guaranteed_code);
            if (!validCode(code)) return json({ error: "保证码格式不对，应为 6 位字母数字" }, 400, origin);
            await setSetting(db, "guaranteed_code", code);
          }
          if (body.guaranteed_uses != null) {
            const u = Math.max(0, Math.min(10000, parseInt(body.guaranteed_uses, 10) || 0));
            await setSetting(db, "guaranteed_uses", u);
          }
          if (body.daily_quota != null) {
            const q = Math.max(0, Math.min(1000, parseInt(body.daily_quota, 10) || 0));
            await setSetting(db, "wheel_daily_quota", q);
          }
          if (body.win_rate_percent != null) {
            const r = Math.max(0, Math.min(100, Number(body.win_rate_percent) || 0));
            await setSetting(db, "wheel_win_rate", r);
          }
          const cfg = await wheelConfig(db);
          return json({ ok: true, daily_quota: cfg.daily_quota, win_rate_percent: cfg.win_rate_percent,
            guaranteed_uses: cfg.guaranteed_uses,
            guaranteed_masked: cfg.guaranteed_code ? mask(cfg.guaranteed_code) : null }, 200, origin);
        }
        if (path === "/api/admin/toggle" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          await db.prepare("UPDATE codes SET disabled = ? WHERE id = ?").bind(body.disabled ? 1 : 0, body.id).run();
          return json({ ok: true }, 200, origin);
        }
      }
      return json({ error: "接口不存在" }, 404, origin);
    } catch (e) {
      console.error("pool-api error", path, e && e.message ? e.message : String(e));
      return json({ error: "服务器出错，稍后再试" }, 500, origin);
    }
  },
};
