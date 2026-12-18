/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// iPad 無線投放：配對伺服器
// 只負責讓電腦（host）和 iPad（sender）找到彼此、交換連線資訊。
// 畫面走 WebRTC 在兩台裝置之間加密傳送，不經過、也不儲存在這支程式。
import { DurableObject } from 'cloudflare:workers';
import { GUEST_SECONDS, guestId, handleAuth, members, sessionId, sha256 } from './auth.js';
import { handleFeedback } from './feedback.js';

export { Members } from './auth.js';
export { NotifyFeed } from './feedback.js'; // 給另一支寄通知信的 Worker 用的服務繫結入口，沒用到可以不管

const MAX_MESSAGE = 64 * 1024;
const MAX_SOCKETS = 80;        // 一整班的 iPad、Chromebook 加上排隊和重連
const MAX_SILENT = 10;         // 連上卻不說自己是誰的連線，超過就關掉最早的
const MAX_RATE = 150;          // 每條連線 10 秒內最多幾則訊息，正常配對大約 20 到 50 則
const MAX_PENDING = 3;
const MAX_ACCEPTED = 60;
const ROOM_IDLE_MS = 2 * 60 * 60 * 1000; // 電腦離線 2 小時後清掉房間
const TURN_TTL_SECONDS = 12 * 60 * 60;
const TRIAL_GRACE_MS = 4000;   // 試用時間到先讓兩邊的網頁自己結束，再由伺服器關掉房間

// 自訂關閉代碼，public/common.js 有對應說明
const CLOSE = { REPLACED: 4001, DENIED: 4003, NOT_FOUND: 4004, TAKEN: 4009, LOGIN: 4010, TRIAL: 4011, BUSY: 4029 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/room\/(\d{6})$/);
    const isSocket = request.headers.get('Upgrade') === 'websocket';
    if (match && !isSocket) return new Response('這個網址只接受 WebSocket 連線', { status: 426 });

    const role = url.searchParams.get('role') === 'host' ? 'host' : 'sender';

    // 限制次數。全校共用一個 IP，所以每個代碼、每種操作分開算，免得有人亂按就害全校連不上；另外有一個寬鬆的總量
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
    const what = match ? `${match[1]}:${role}` : url.pathname;
    const changes = isSocket || request.method !== 'GET';
    const limits = [env.TOTAL_LIMIT.limit({ key: ip })];
    if (changes) limits.push(env.JOIN_LIMIT.limit({ key: `${ip}:${what}` }));
    if ((await Promise.all(limits)).some((r) => !r.success)) {
      return Response.json({ error: '操作太頻繁，請稍後再試。' }, { status: 429 });
    }
    // 會改資料的請求和 WebSocket 只接受自己網站發出的
    if (changes && !sameOrigin(request, url)) return new Response('不允許的來源', { status: 403 });

    if (!match) {
      return (await handleAuth(request, env, url.pathname)) ?? (await handleFeedback(request, env, url.pathname))
        ?? new Response('找不到這個頁面', { status: 404 });
    }

    // 電腦（接收端）要登入，或用只能試用一次的遊客身分；iPad（投放端）靠電腦上的 QR Code 或允許，不用登入
    const guest = role === 'host' && url.searchParams.has('guest');
    const guestKey = guest ? await guestId(request, env) : null;
    if (guest && !guestKey) return refuse(CLOSE.TRIAL, 'trial used');
    const session = role === 'host' && !guest ? await sessionId(request) : null;
    if (role === 'host' && !guest && !(session && (await members(env).whoIs(session)))) return refuse(CLOSE.LOGIN, 'login');
    const headers = new Headers(request.headers);
    headers.set('X-Cast-Role', role);
    headers.set('X-Cast-Guest', guestKey ?? ''); // 這幾個一定要覆蓋，免得有人自己帶標頭
    headers.set('X-Cast-Session', session ?? '');
    return env.ROOM.get(env.ROOM.idFromName(match[1])).fetch(new Request(request, { headers }));
  },
};

// 瀏覽器看不到 WebSocket 連線失敗的原因，所以先接通再用關閉代碼說明
function refuse(code, reason) {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

// 連 https 也要一樣：只比對網域的話，有人在同一個網路假造 http 版的網頁，就能冒用登入狀態送出要求
function sameOrigin(request, url) {
  try {
    return new URL(request.headers.get('Origin')).origin === url.origin;
  } catch {
    return false;
  }
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // 心跳由平台直接回覆，不會把休眠中的房間叫醒
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.rates = new WeakMap(); // 連線 → { since, count }
  }

  async fetch(request) {
    // 只算還開著的；電腦不受限制，免得有人佔滿連線，電腦重新整理後就回不來
    const role = request.headers.get('X-Cast-Role');
    const open = this.ctx.getWebSockets().filter((s) => s.readyState === WebSocket.OPEN);
    if (role !== 'host' && open.length >= MAX_SOCKETS) {
      return new Response('這個代碼的連線太多', { status: 503 });
    }
    const silent = this.sockets(null);
    if (silent.length >= MAX_SILENT) silent[0].close(1008, 'hello first');
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      role: null,
      may: role,
      guest: request.headers.get('X-Cast-Guest') || null,
      session: request.headers.get('X-Cast-Session') || null,
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // 房間資料：{ token: 電腦的通行碼, key: QR Code 內的通行碼, guest: 遊客編號（登入的人是 null）,
  //             accepted: [{ id, token, started: 回報過開始投放 }], trialEnds: 試用什麼時候結束（開始計時後才有） }
  get room() {
    return this.ctx.storage.kv.get('room');
  }
  set room(value) {
    this.ctx.storage.kv.put('room', value);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) return ws.close(1009, 'too large');
    if (this.tooFast(ws)) return ws.close(1008, 'too fast');
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return ws.close(1007, 'bad json');
    }
    if (!msg || typeof msg !== 'object') return ws.close(1007, 'bad json');
    const me = ws.deserializeAttachment();
    if (!me.role) {
      if (msg.t === 'host' && me.may === 'host') return this.joinHost(ws, msg, me);
      if (msg.t === 'join' && me.may === 'sender') return this.joinSender(ws, msg);
      return ws.close(1008, 'hello first');
    }
    if (msg.t === 'started') return this.startTrial(me.role === 'host' ? msg.from : me.id);
    if (me.role === 'host') return this.fromHost(msg);
    if (me.role === 'sender' && msg.t === 'signal') {
      send(this.host(), { t: 'signal', from: me.id, data: msg.data });
    }
  }

  tooFast(ws) {
    const now = Date.now();
    const rate = this.rates.get(ws);
    if (rate && now - rate.since < 10_000) return ++rate.count > MAX_RATE;
    this.rates.set(ws, { since: now, count: 1 });
    return false;
  }

  async joinHost(ws, msg, { guest, session }) {
    if (!isToken(msg.token) || !isToken(msg.key)) return ws.close(1008, 'bad token');
    const room = this.room;
    // 遊客和登入的人不能共用房間，身分變了就要換代碼，否則時間限制會亂掉
    if (room && (room.token !== msg.token || !!room.guest !== !!guest)) return ws.close(CLOSE.TAKEN, 'taken');
    this.room = room ? { ...room, guest } : { token: msg.token, key: msg.key, guest, accepted: [] };

    for (const old of this.sockets('host')) old.close(CLOSE.REPLACED, 'replaced');
    ws.serializeAttachment({ role: 'host', session });
    if (!room?.trialEnds) this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);

    for (const s of this.sockets('sender')) send(s, { t: 'host-online', fresh: !!msg.fresh });
    const ice = await this.iceServers();
    const ids = (role) => [...new Set(this.sockets(role).map((s) => s.deserializeAttachment().id))];
    const pending = this.sockets('pending').map((s) => s.deserializeAttachment()).map(({ id, check }) => ({ id, check }));
    send(ws, { t: 'ready', ...ice, ...(await this.trial()), pending, senders: ids('sender') });
  }

  async joinSender(ws, msg) {
    if (!isToken(msg.token)) return ws.close(1008, 'bad token');
    if (!this.room) return ws.close(CLOSE.NOT_FOUND, 'not found');
    if (this.room.guest && !(await members(this.env).trialLeft([this.room.guest, await sha256(msg.token)]))) {
      return ws.close(CLOSE.TRIAL, 'trial used');
    }
    await this.checkHost();
    const room = this.room; // 上面等待的時候房間可能變了，要重新讀；同一條連線也可能送了兩次 join
    if (ws.deserializeAttachment().role) return;
    // 帶了別間的通行碼：掃到舊的 QR Code，代碼已經換人用了
    if (!room || (msg.key !== undefined && msg.key !== room.key)) return ws.close(CLOSE.NOT_FOUND, 'not found');

    // 允許過的同一台裝置、掃了 QR Code 的直接放行（全班可以一起掃）。
    // 手動輸入代碼的要電腦同意，免得教室外的人猜到 6 個數字就投進來
    const known = room.accepted.find((a) => a.token === msg.token);
    if (known || msg.key === room.key) {
      return this.accept(ws, known?.id ?? crypto.randomUUID(), msg.token, !!msg.fresh);
    }
    if (this.sockets('pending').length >= MAX_PENDING) return ws.close(CLOSE.BUSY, 'busy');
    const id = crypto.randomUUID();
    // 兩邊都顯示同一個號碼，才分得出要求連線的是哪一台
    const used = this.sockets('pending').map((s) => s.deserializeAttachment().check);
    let check;
    do check = 10 + (crypto.getRandomValues(new Uint8Array(1))[0] % 90);
    while (used.includes(check));
    ws.serializeAttachment({ role: 'pending', id, token: msg.token, check });
    send(ws, { t: 'waiting', check });
    send(this.host(), { t: 'request', id, check });
  }

  // 電腦登出、被移出名單，或管理員換了密碼之後，已經開著的網頁也不能再接新的 iPad
  async checkHost() {
    const host = this.host();
    const session = host?.deserializeAttachment().session;
    if (session && !(await members(this.env).whoIs(session))) host.close(CLOSE.LOGIN, 'login');
  }

  async accept(ws, id, token, fresh) {
    const room = this.room;
    if (!room.accepted.some((a) => a.id === id)) {
      room.accepted = [...room.accepted, { id, token }].slice(-MAX_ACCEPTED);
      this.room = room;
    }
    for (const old of this.sockets('sender')) {
      if (old !== ws && old.deserializeAttachment().id === id) old.close(CLOSE.REPLACED, 'replaced');
    }
    ws.serializeAttachment({ role: 'sender', id });
    const ice = await this.iceServers();
    send(ws, { t: 'accepted', ...ice, ...(await this.trial(token)), hostOnline: !!this.host() });
    send(this.host(), { t: 'sender-online', id, fresh });
  }

  async fromHost(msg) {
    if (msg.t === 'signal') {
      const target = this.sockets('sender').find((s) => s.deserializeAttachment().id === msg.to);
      return send(target, { t: 'signal', data: msg.data });
    }
    if (msg.t === 'close-room') return this.closeRoom();
    const ws = this.sockets('pending').find((s) => s.deserializeAttachment().id === msg.id);
    if (!ws) return;
    if (msg.t === 'allow') {
      await this.checkHost();
      if (!this.host() || ws.deserializeAttachment().role !== 'pending') return;
      const { id, token } = ws.deserializeAttachment();
      return this.accept(ws, id, token, true);
    }
    if (msg.t === 'deny') ws.close(CLOSE.DENIED, 'denied');
  }

  async webSocketClose(ws) {
    this.left(ws);
  }
  async webSocketError(ws) {
    this.left(ws);
  }

  left(ws) {
    const me = ws.deserializeAttachment();
    if (me.role === 'pending') send(this.host(), { t: 'request-gone', id: me.id });
    // 同一台 iPad 重新連線時，舊連線會比新連線晚關，這時不算離線
    const stillHere = () => this.sockets('sender').some((s) => s !== ws && s.deserializeAttachment().id === me.id);
    if (me.role === 'sender' && !stillHere()) send(this.host(), { t: 'sender-offline', id: me.id });
    if (me.role === 'host' && !this.host(ws) && this.room) {
      for (const s of this.sockets('sender')) send(s, { t: 'host-offline' });
      if (!this.room.trialEnds) this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    }
  }

  async alarm() {
    if (this.room?.trialEnds) return this.closeRoom(CLOSE.TRIAL);
    if (!this.host()) return this.closeRoom();
    this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS); // 電腦還開著，晚點再看
  }

  async closeRoom(code = CLOSE.NOT_FOUND) {
    const roles = code === CLOSE.TRIAL ? ['host', 'sender', 'pending'] : ['sender', 'pending'];
    for (const s of roles.flatMap((role) => this.sockets(role))) s.close(code, 'closed');
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  sockets(role) {
    return this.ctx
      .getWebSockets()
      .filter((s) => s.readyState === WebSocket.OPEN && s.deserializeAttachment()?.role === role);
  }
  host(except) {
    return this.sockets('host').find((s) => s !== except);
  }

  // 遊客試用：limit 是總共幾秒（0 是不限），left 是還剩幾毫秒。
  // 畫面不經過伺服器，切不斷投放，所以由伺服器記時間、兩邊的網頁各自到時間就停
  async trial(ipadToken) {
    const guest = this.room?.guest;
    if (!guest) return { limit: 0, left: 0 };
    const ids = ipadToken ? [guest, await sha256(ipadToken)] : [guest];
    return { limit: GUEST_SECONDS, left: await members(this.env).trialLeft(ids) };
  }

  // 兩邊連上後都會回報，收到任何一邊的就開始計時。重新整理、換代碼都不會重算。
  // 每台 iPad 只算第一次回報，結束時間也只會提早、不會延後：一直重送也拖不了時間
  async startTrial(id) {
    const { token, guest, accepted } = this.room ?? {};
    const ipad = guest && accepted.find((a) => a.id === id);
    if (!ipad || ipad.started) return;
    ipad.started = true;
    this.room = { ...this.room, accepted };
    this.endTrialBy(Date.now() + GUEST_SECONDS * 1000);
    const left = await members(this.env).startTrial([guest, await sha256(ipad.token)]);
    if (this.room?.token !== token) return; // 等待的時候換了房間
    this.endTrialBy(Date.now() + left);
    const rest = Math.max(0, this.room.trialEnds - Date.now());
    for (const s of [...this.sockets('host'), ...this.sockets('sender')]) send(s, { t: 'trial', left: rest });
  }

  endTrialBy(time) {
    const trialEnds = Math.min(time, this.room.trialEnds ?? Infinity);
    this.room = { ...this.room, trialEnds };
    this.ctx.storage.setAlarm(trialEnds + TRIAL_GRACE_MS);
  }

  // 直連用的 STUN 一定有；有設定 TURN 金鑰時，再加上擋直連時用的中繼（中繼要錢，不給遊客用）
  async iceServers() {
    const stun = { ice: [{ urls: 'stun:stun.cloudflare.com:3478' }], relay: false };
    const { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: token } = this.env;
    if (!id || !token || this.room?.guest) return stun;
    try {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { ice: (await res.json()).iceServers, relay: true };
    } catch (err) {
      console.error('取得 TURN 憑證失敗，改用直連：', err.message);
      return stun;
    }
  }
}

function isToken(value) {
  return typeof value === 'string' && /^[\w-]{22}$/.test(value);
}

function send(ws, msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
