/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 登入：驗證 Google（Firebase）登入憑證或共用密碼、管理登入狀態與使用名單
import { DurableObject } from 'cloudflare:workers';

const SESSION_MS = 12 * 60 * 60 * 1000; // 登入維持 12 小時，大約一個上班日
const COOKIE = '__Host-cast';
const FRESH_LOGIN_SECONDS = 10 * 60;    // 只接受剛剛才登入的憑證，舊憑證被拿走也不能用
const CLOCK_SKEW_SECONDS = 60;
const MAX_BODY = 200_000;               // 一次加 500 個 Email 也夠用，再大就不讀

// 共用密碼：由管理員在「名單與密碼」頁設定，發給要用的人。只存加鹽的雜湊值，看不出原本的密碼
const BY_PASSWORD = 'password';          // 用密碼登入的人在 sessions 裡記成這個。沒有 @，不會和 Email 重複
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 100;
const PASSWORD_ROUNDS = 100_000;         // Cloudflare 允許的上限。改了的話，已設定的密碼都會失效
const WRONG_WINDOW_MS = 10 * 60 * 1000;  // 10 分鐘內猜錯太多次就先不給試
const WRONG_PER_IP = 20;                 // 全校共用一個 IP，不能設太低
const WRONG_TOTAL = 300;

// 遊客試用：每台電腦、每台 iPad 都只有一次，從第一次連上開始算，共幾秒。
// 改的話，index.html、login.html、guide.html 裡寫的「1 分鐘」也要改
export const GUEST_SECONDS = 60;
const TRIAL_MS = GUEST_SECONDS * 1000;
const TRIAL_COOKIE = '__Host-cast-trial';
const TRIAL_KEEP_MS = 400 * 24 * 60 * 60 * 1000; // 瀏覽器最多讓 Cookie 保存 400 天，紀錄也保留一樣久

// 問題回報：同一個對外 IP 一小時內最多送幾則（全校共用一個 IP，不能太低）；待處理的太多就先不收
const FEEDBACK_WINDOW_MS = 60 * 60 * 1000;
const FEEDBACK_PER_IP = 20;
const FEEDBACK_OPEN_MAX = 300;
const FEEDBACK_DONE_KEEP = 100;

/* ---------- 驗證 Google 登入憑證 ---------- */

let keyCache = new Map(); // kid → 公鑰
let keysAt = 0;

async function signingKey(kid, env) {
  // Google 會定期更換金鑰，遇到沒看過的 kid 才重新下載；10 秒最多一次，免得有人亂送 kid 害我們一直下載
  if (!keyCache.has(kid) && Date.now() - keysAt > 10_000) {
    const res = await fetch(env.GOOGLE_JWKS_URL);
    if (!res.ok) throw new Error(`下載 Google 公鑰失敗：HTTP ${res.status}`);
    const { keys } = await res.json();
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    keyCache = new Map(await Promise.all(
      keys.map(async (jwk) => [jwk.kid, await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify'])]),
    ));
    keysAt = Date.now();
  }
  return keyCache.get(kid);
}

const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const parsePart = (text) => JSON.parse(new TextDecoder().decode(fromBase64Url(text)));

/** 憑證有效就回傳小寫的 Email，否則回傳 null */
export async function verifyGoogleToken(token, env) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) return null;
  let header, claims, signature;
  try {
    header = parsePart(parts[0]);
    claims = parsePart(parts[1]);
    signature = fromBase64Url(parts[2]);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  const key = await signingKey(header.kid, env);
  if (!key) return null;
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed))) return null;

  const now = Date.now() / 1000;
  const valid =
    claims.iss === `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}` &&
    claims.aud === env.FIREBASE_PROJECT_ID &&
    claims.exp > now &&
    claims.iat <= now + CLOCK_SKEW_SECONDS &&
    claims.auth_time <= now + CLOCK_SKEW_SECONDS &&
    claims.auth_time > now - FRESH_LOGIN_SECONDS &&
    typeof claims.sub === 'string' && claims.sub !== '' &&
    claims.firebase?.sign_in_provider === 'google.com' &&
    claims.email_verified === true &&
    typeof claims.email === 'string';
  return valid ? claims.email.toLowerCase() : null;
}

/* ---------- 登入狀態（Cookie） ---------- */

export const members = (env) => env.MEMBERS.get(env.MEMBERS.idFromName('members'));

const encode = (text) => new TextEncoder().encode(text);
const toHex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

export const sha256 = async (text) => toHex(await crypto.subtle.digest('SHA-256', encode(text)));

/** 回傳「鹽.雜湊值」。前後的空白不算，免得複製時多帶到 */
async function hashPassword(password, salt = toHex(crypto.getRandomValues(new Uint8Array(16)))) {
  const key = await crypto.subtle.importKey('raw', encode(password.trim().normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bytes = Uint8Array.from(salt.match(/../g), (h) => parseInt(h, 16));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes, iterations: PASSWORD_ROUNDS }, key, 256);
  return `${salt}.${toHex(bits)}`;
}

const readCookie = (request, name = COOKIE) =>
  (request.headers.get('Cookie') ?? '').match(new RegExp(`(?:^|; )${name}=([0-9a-f]{64})(?:;|$)`))?.[1];
const cookieHeader = (value, maxAge, name = COOKIE) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const randomHex = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

/** 這個瀏覽器的登入編號（雜湊值）；沒有登入 Cookie 就是 null */
export async function sessionId(request) {
  const token = readCookie(request);
  return token ? sha256(token) : null;
}

/** 目前登入的人：{ email, admin }；沒登入、過期或已被移出名單都是 null */
export async function currentUser(request, env) {
  const id = await sessionId(request);
  return id && members(env).whoIs(id);
}

/** 這台電腦的遊客編號（雜湊值）。還有試用時間才回傳，用完或沒有編號都是 null */
export async function guestId(request, env) {
  const token = readCookie(request, TRIAL_COOKIE);
  const id = token && (await sha256(token));
  return id && (await members(env).trialLeft([id])) > 0 ? id : null;
}

/* ---------- 登入與名單的 API ---------- */

export const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

/** 不是登入相關的網址就回傳 undefined。來源（Origin）由呼叫端先檢查過 */
export async function handleAuth(request, env, path) {
  const route = `${request.method} ${path}`;

  if (route === 'GET /api/me') {
    const user = await currentUser(request, env);
    if (user?.admin) user.feedback = await members(env).openFeedback(); // 管理員在首頁看得到有幾則待處理的回報
    return user ? json(user) : json({ error: '請先登入' }, 401);
  }

  if (route === 'POST /api/login') {
    const { idToken } = await readJson(request);
    const email = await verifyGoogleToken(idToken, env);
    if (!email) return json({ error: '登入沒有通過驗證，請再試一次。' }, 401);
    const token = randomHex();
    if (!(await members(env).startSession(await sha256(token), email))) {
      const hint = env.TEACHER_DOMAIN ? `請改用 @${env.TEACHER_DOMAIN} 的帳號登入，或` : '';
      return json({ error: `${email} 沒有使用權限。${hint}請管理員把 Email 加入名單。` }, 403);
    }
    return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader(token, SESSION_MS / 1000) });
  }

  if (route === 'POST /api/login-password') {
    const { password } = await readJson(request);
    const token = randomHex();
    const result = await members(env).startPasswordSession(await sha256(token), String(password ?? ''), guesser(request));
    if (result === 'busy') return json({ error: '密碼錯誤太多次，請 10 分鐘後再試，或改用 Google 帳號登入。' }, 429);
    if (result !== 'ok') return json({ error: '密碼不正確。請向管理員確認目前的密碼。' }, 401);
    return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader(token, SESSION_MS / 1000) });
  }

  // 遊客試用：GET 只看用過了沒，POST 才發編號給這台電腦
  if (path === '/api/guest') {
    const has = !!readCookie(request, TRIAL_COOKIE);
    const used = has && !(await guestId(request, env));
    if (request.method === 'GET') return json({ used });
    if (request.method === 'POST') {
      if (used) return json({ error: '這台電腦已經用過遊客試用。' }, 403);
      return json({ ok: true }, 200, has ? {} : { 'Set-Cookie': cookieHeader(randomHex(), TRIAL_KEEP_MS / 1000, TRIAL_COOKIE) });
    }
  }

  if (route === 'POST /api/logout') {
    const id = await sessionId(request);
    if (id) await members(env).endSession(id);
    return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader('', 0) });
  }

  if (path === '/api/members' || route === 'POST /api/password') {
    const user = await currentUser(request, env);
    if (!user) return json({ error: '請先登入' }, 401);
    if (!user.admin) return json({ error: '只有管理員可以管理名單和密碼' }, 403);
    if (path === '/api/password') {
      const password = String((await readJson(request)).password ?? '').trim();
      if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
        return json({ error: `密碼要 ${PASSWORD_MIN} 到 ${PASSWORD_MAX} 個字。` }, 400);
      }
      return json(await members(env).setPassword(password));
    }
    if (request.method === 'POST') {
      const { emails } = await readJson(request);
      const list = Array.isArray(emails) ? emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean) : [];
      const wrong = list.filter((e) => e.length > 254 || !EMAIL.test(e));
      if (!list.length || list.length > 500) return json({ error: '請輸入 1 到 500 個 Email。' }, 400);
      if (wrong.length) return json({ error: `這些不是正確的 Email：${wrong.slice(0, 5).join('、')}` }, 400);
      return json(await members(env).add(list));
    }
    if (request.method === 'DELETE') {
      const { email } = await readJson(request);
      return json(await members(env).remove(String(email).toLowerCase()));
    }
    if (request.method === 'GET') return json(await members(env).list());
  }
}

/** 猜密碼的次數依這個計算。IPv6 一台裝置就能換很多位址，所以只看前半段 */
export function guesser(request) {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
}

export async function readJson(request, max = MAX_BODY) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
      if ((size += chunk.byteLength) > max) return {};
      chunks.push(chunk);
    }
    const body = JSON.parse(await new Blob(chunks).text());
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

/* ---------- 名單資料（整個網站只有一份） ---------- */

export class Members extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.admin = env.ADMIN_EMAIL.toLowerCase();
    this.teacherDomain = (env.TEACHER_DOMAIN ?? '').trim().toLowerCase(); // 這個網域的 Google 帳號不用加入名單。空白就是沒有
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS members (email TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS passwords (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, set_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS wrong_passwords (ip TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        shot TEXT NOT NULL, ctx TEXT NOT NULL, who TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', ip TEXT NOT NULL);
    `);
  }

  allowed(email) {
    if (email === this.admin || email === BY_PASSWORD) return true;
    if (this.teacherDomain && email.endsWith(`@${this.teacherDomain}`)) return true;
    return this.sql.exec('SELECT 1 FROM members WHERE email = ?', email).toArray().length > 0;
  }

  // 資料庫只存登入代碼的雜湊值，資料外流也無法拿來登入
  startSession(id, email) {
    if (!this.allowed(email)) return false;
    this.sql.exec('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    this.sql.exec('INSERT INTO sessions VALUES (?, ?, ?)', id, email, Date.now() + SESSION_MS);
    return true;
  }

  whoIs(id) {
    const [row] = this.sql.exec('SELECT email FROM sessions WHERE id = ? AND expires_at > ?', id, Date.now()).toArray();
    if (!row || !this.allowed(row.email)) return null;
    return { email: row.email === BY_PASSWORD ? '密碼登入' : row.email, admin: row.email === this.admin };
  }

  /* 共用密碼 */

  get password() {
    const [row] = this.sql.exec('SELECT hash, set_at AS setAt FROM passwords').toArray();
    return row ?? { hash: '', setAt: 0 }; // 還沒設定密碼，不能用密碼登入
  }

  /** 回傳 'ok'、'wrong'（密碼不對）或 'busy'（錯太多次） */
  async startPasswordSession(id, password, ip) {
    this.sql.exec('DELETE FROM wrong_passwords WHERE at < ?', Date.now() - WRONG_WINDOW_MS);
    const [count] = this.sql.exec('SELECT COUNT(*) AS total, TOTAL(ip = ?) AS mine FROM wrong_passwords', ip).toArray();
    if (count.mine >= WRONG_PER_IP || count.total >= WRONG_TOTAL) return 'busy';
    const { hash } = this.password;
    if (!hash || !password.trim() || password.length > PASSWORD_MAX * 2) return 'wrong';
    // 先記一次，密碼對了再刪掉：同時送很多次也不能多猜
    const { rowid } = this.sql.exec('INSERT INTO wrong_passwords VALUES (?, ?) RETURNING rowid', ip, Date.now()).one();
    const tried = await hashPassword(password, hash.split('.')[0]);
    if (tried !== hash || this.password.hash !== hash) return 'wrong';
    this.sql.exec('DELETE FROM wrong_passwords WHERE rowid = ?', rowid);
    this.startSession(id, BY_PASSWORD);
    return 'ok';
  }

  /** 換密碼後，用舊密碼登入的人都要重新登入 */
  async setPassword(password) {
    const hash = await hashPassword(password);
    this.sql.exec('INSERT OR REPLACE INTO passwords VALUES (1, ?, ?)', hash, Date.now());
    this.sql.exec('DELETE FROM sessions WHERE email = ?', BY_PASSWORD);
    this.sql.exec('DELETE FROM wrong_passwords');
    return this.list();
  }

  endSession(id) {
    this.sql.exec('DELETE FROM sessions WHERE id = ?', id);
  }

  /* 遊客試用。ids 是電腦和 iPad 的編號雜湊值，不含任何個人資料；其中一台用過就算用過 */

  /** 還剩幾毫秒。都沒用過就是完整的時間 */
  trialLeft(ids) {
    const starts = ids.flatMap((id) => this.sql.exec('SELECT started_at AS at FROM trials WHERE id = ?', id).toArray());
    return starts.length ? Math.max(0, Math.min(...starts.map((s) => s.at)) + TRIAL_MS - Date.now()) : TRIAL_MS;
  }

  /** 真的連上了，開始計時；已經開始過就沿用原本的時間。回傳還剩幾毫秒 */
  startTrial(ids) {
    const left = this.trialLeft(ids);
    const startedAt = Date.now() + left - TRIAL_MS;
    this.sql.exec('DELETE FROM trials WHERE started_at < ?', Date.now() - TRIAL_KEEP_MS);
    if (left > 0) for (const id of ids) this.sql.exec('INSERT OR IGNORE INTO trials VALUES (?, ?)', id, startedAt);
    return left;
  }

  list() {
    const rows = this.sql.exec('SELECT email, added_at AS addedAt FROM members ORDER BY email').toArray();
    return { admin: this.admin, members: rows, passwordSetAt: this.password.setAt, teacherDomain: this.teacherDomain };
  }

  add(emails) {
    for (const email of emails) {
      if (email !== this.admin) this.sql.exec('INSERT OR IGNORE INTO members VALUES (?, ?)', email, Date.now());
    }
    return this.list();
  }

  /* 問題回報（src/feedback.js 會先檢查內容） */

  /** 回傳 'ok' 或 'busy'（同一個網路送太多，或待處理的已經太多） */
  addFeedback({ kind, text, shot, ctx, who }, ip) {
    const now = Date.now();
    const [count] = this.sql.exec(
      "SELECT TOTAL(ip = ? AND at > ?) AS mine, TOTAL(status = 'open') AS open FROM feedback", ip, now - FEEDBACK_WINDOW_MS).toArray();
    if (count.mine >= FEEDBACK_PER_IP || count.open >= FEEDBACK_OPEN_MAX) return 'busy';
    this.sql.exec('INSERT INTO feedback (at, kind, text, shot, ctx, who, ip) VALUES (?, ?, ?, ?, ?, ?, ?)', now, kind, text, shot, JSON.stringify(ctx), who, ip);
    // 處理好的只留最新的一些，免得越存越多
    this.sql.exec(`DELETE FROM feedback WHERE status = 'done' AND id NOT IN
      (SELECT id FROM feedback WHERE status = 'done' ORDER BY id DESC LIMIT ?)`, FEEDBACK_DONE_KEEP);
    return 'ok';
  }

  /** 管理員看的清單，新的在前面。不回傳 IP */
  feedbackList() {
    return this.sql.exec('SELECT id, at, kind, text, shot, ctx, who, status FROM feedback ORDER BY id DESC').toArray()
      .map((row) => ({ ...row, ctx: JSON.parse(row.ctx) }));
  }

  /** 給 Gmail 通知用（src/feedback.js 的 NotifyFeed）：at 之後的回報，舊的在前。不含截圖和 IP */
  feedbackSince(at, limit) {
    return this.sql.exec(`SELECT at, kind, text, ctx, who, length(shot) > 0 AS shot FROM feedback
      WHERE at > ? ORDER BY at, id LIMIT ?`, at, limit).toArray().map((row) => ({ ...row, ctx: JSON.parse(row.ctx), shot: !!row.shot }));
  }

  openFeedback() {
    return this.sql.exec("SELECT COUNT(*) AS n FROM feedback WHERE status = 'open'").one().n;
  }

  setFeedback(id, status) {
    if (status === 'gone') this.sql.exec('DELETE FROM feedback WHERE id = ?', id);
    else this.sql.exec('UPDATE feedback SET status = ? WHERE id = ?', status, id);
    return this.feedbackList();
  }

  remove(email) {
    this.sql.exec('DELETE FROM members WHERE email = ?', email);
    if (email !== this.admin) this.sql.exec('DELETE FROM sessions WHERE email = ?', email);
    return this.list();
  }
}
