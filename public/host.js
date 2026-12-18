/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 電腦端：顯示代碼與 QR Code，接收 iPad 的畫面
import {
  $, candidateQueue, connectRoom, duration, formatCode, isTouchApple, keepAwake,
  randomCode, randomToken, readSession, writeSession,
} from './common.js';
import { backdrop, confetti, pointerGlow, swap, tilt } from './fx.js';
import { setupFeedback } from './feedback.js';
import { qrPath } from './qr.js';

const CONNECT_TIMEOUT_MS = 20_000; // 這麼久還沒連上就提示可能的原因
const LOST_LIMIT_MS = 60_000;      // 斷線這麼久沒恢復就回到等待畫面
const BEAT_LATE_MS = 6_000;        // iPad 網頁每 2 秒報到一次，超過就算暫停執行
const TURN_WAIT_MS = 800;          // iPad 轉向後，等畫面換好大小再決定要不要補轉

const MAX_GRID = 9;                // 並排最多幾台，排成 3×3
const MAX_LIVE = 12;               // 同時連著的裝置最多幾台，其他的排隊，不先建立連線
const stayAwake = keepAwake();
let identity;         // { code, token, key }
let room;             // 與配對伺服器的連線
let ice = [];
let relay = false;
const casts = new Map(); // 連著的投放，裝置編號 → { from, sid, pc, queue, tile, video, ... }
let held = [];           // 排隊、還沒建立連線的：{ from, sid, offer, candidates }
let shown = [];          // 顯示在電腦上的裝置
let wanted = readSession('shown') ?? []; // 上次顯示的，電腦重新整理後各台重新連上時照原樣排
let focus = null;        // 並排時放大的那一台
let layout = readSession('layout') === 'single' ? 'single' : 'grid'; // grid：最多 9 台並排；single：一次一台
const labels = new Map(readSession('labels') ?? []); // 裝置編號 → 幾號，讓老師叫得出來
let log = [];
let loginExpired = false;
let guest = false;    // 沒登入，用遊客身分試用
let limit = 0;        // 遊客試用總共幾秒，0 是不限
let endsAt = 0;       // 試用什麼時候結束，還沒開始計時是 0
const paired = new Set(); // 目前連著、已配對的 iPad

const scene = backdrop();
pointerGlow();
tilt($('qr-card'));

/* ---------- 房間 ---------- */

function openRoom() {
  identity = readSession('host') ?? { code: randomCode(), token: randomToken(), key: randomToken() };
  writeSession('host', identity);
  drawCode();
  setStatus('連線中', false);
  room = connectRoom({
    code: identity.code,
    role: 'host',
    guest,
    hello: (fresh) => ({ t: 'host', token: identity.token, key: identity.key, fresh }),
    onMessage,
    onOffline: () => setStatus('網路中斷，正在重新連線', false),
    onFatal(reason) {
      if (reason === 'taken') return changeCode(); // 代碼剛好有人在用，換一組
      if (reason === 'trial') return trialOver();
      if (reason === 'login') {
        // 登入過期。投放中的畫面是兩台裝置直接連，不要打斷，等結束再重新登入
        loginExpired = true;
        if (!casts.size) goLogin();
        return;
      }
      setStatus('這組代碼已在另一個分頁開啟。要在這裡接收，請按「更換代碼」', false);
    },
  });
}

function changeCode() {
  room?.send({ t: 'close-room' });
  room?.close();
  closeAsk();
  writeSession('host', null);
  openRoom();
}

function drawCode() {
  $('site').textContent = location.host;
  $('site-send').textContent = `${location.host}/send`;
  // 每個數字一張牌，換代碼時會依序翻出來
  $('code').replaceChildren(...[...formatCode(identity.code)].map((char, i) => {
    const tile = document.createElement('span');
    tile.className = char === ' ' ? 'gap' : 'digit';
    tile.textContent = char.trim();
    tile.style.setProperty('--i', i);
    return tile;
  }));
  // 通行碼放在 # 後面，瀏覽器不會把它送到伺服器
  const { size, path } = qrPath(`${location.origin}/send#${identity.code}.${identity.key}`);
  for (const qr of [$('qr'), $('join-qr')]) {
    qr.setAttribute('viewBox', `0 0 ${size} ${size}`);
    qr.firstElementChild.setAttribute('d', path);
  }
  $('join-site').textContent = `${location.host}/send`;
  $('join-code').textContent = formatCode(identity.code);
}

function setStatus(text, on) {
  $('status-text').textContent = text;
  $('status').classList.toggle('on', on);
}

/** 依照有沒有 iPad 連著，更新 QR Code 卡片、步驟和狀態。celebrate：剛配對上，放彩帶 */
function showPaired(celebrate = false) {
  const on = paired.size > 0;
  $('qr-card').classList.toggle('paired', on);
  $('paired').hidden = !on;
  $('lobby').dataset.step = on ? '2' : '1';
  if (casts.size) return;
  setStatus(on ? '裝置已配對，等待按下「開始投放」' : '等待裝置連線', true);
  if (on && celebrate) {
    const r = $('qr-card').getBoundingClientRect();
    confetti(r.left + r.width / 2, r.top + r.height / 2);
  }
}

let early = []; // 網頁剛開，還沒收到 ready 就先到的連線要求

function onMessage(msg) {
  switch (msg.t) {
    case 'ready':
      ice = msg.ice;
      relay = msg.relay;
      limit = msg.limit;
      setTrial(msg.left);
      paired.clear();
      for (const id of msg.senders ?? []) paired.add(id);
      showPaired();
      for (const { id, check } of msg.pending) askToJoin(id, check);
      for (const m of early?.splice(0) ?? []) onSignal(m.from, m.data);
      early = null;
      break;
    case 'request':
      askToJoin(msg.id, msg.check);
      break;
    case 'request-gone':
      closeAsk(msg.id);
      break;
    case 'sender-online':
      // 裝置重新整理了網頁，原本的投放就不會再回來
      if (msg.fresh) {
        endCast(msg.id);
        dropHeld(msg.id);
      }
      paired.add(msg.id);
      labelOf(msg.id);
      showPaired(msg.fresh);
      drawRoster();
      break;
    case 'sender-offline':
      paired.delete(msg.id);
      dropHeld(msg.id); // 重新連上時會再報名一次
      showPaired();
      drawRoster();
      break;
    case 'trial':
      endsAt = Math.min(endsAt || Infinity, Date.now() + msg.left); // 伺服器記的時間，只會提早
      break;
    case 'signal':
      if (!msg.data || typeof msg.data !== 'object') break;
      // 還不知道有沒有時間限制、要用哪個伺服器連線，先留著，收到 ready 再處理
      if (early) early.push(msg);
      else onSignal(msg.from, msg.data);
      break;
  }
}

/* ---------- 詢問視窗（一次一個，其他排隊） ---------- */

const questions = [];

function ask(question) {
  if (questions.some((q) => q.id === question.id)) return;
  questions.push(question);
  if (questions.length === 1) showAsk();
}

let asking = null; // 正在顯示的問題

function showAsk() {
  const q = questions[0];
  if (q === asking) return;
  const next = !!asking && !!q;
  asking = q;
  if (!q) return $('ask').close();
  // 上一題剛答完就換下一題時，先停用一下，免得連按兩下把下一台也允許了
  $('ask-yes').disabled = next;
  if (next) setTimeout(() => ($('ask-yes').disabled = false), 600);
  $('ask-title').textContent = q.title;
  $('ask-text').textContent = q.text;
  $('ask-yes').textContent = q.yes;
  $('ask-no').textContent = q.no;
  if (!$('ask').open) $('ask').showModal();
}

function answerAsk(yes) {
  const q = questions.shift();
  showAsk();
  if (yes) q?.onYes();
  else q?.onNo();
}

function closeAsk(id) {
  for (let i = questions.length - 1; i >= 0; i--) {
    if (!id || questions[i].id === id) questions.splice(i, 1);
  }
  showAsk();
}

function askToJoin(id, check) {
  ask({
    id,
    title: `${check} 號裝置想連線`,
    text: `請看您要投放的裝置，上面的號碼也是 ${check} 才按「允許」。不一樣就是別人的裝置。`,
    yes: '允許',
    no: '拒絕',
    onYes: () => room.send({ t: 'allow', id }),
    onNo: () => room.send({ t: 'deny', id }),
  });
}

$('ask-yes').onclick = () => answerAsk(true);
$('ask-no').onclick = () => answerAsk(false);
$('ask').addEventListener('cancel', (e) => {
  e.preventDefault();
  answerAsk(false);
});

/* ---------- WebRTC ---------- */

const signal = (to, data) => room.send({ t: 'signal', to, data });

function labelOf(id) {
  if (!labels.has(id)) {
    labels.set(id, Math.max(0, ...labels.values()) + 1);
    writeSession('labels', [...labels].slice(-60));
  }
  return labels.get(id);
}

function onSignal(from, data) {
  const me = casts.get(from);
  const current = me?.sid === data.sid ? me : null;
  const waiting = held.find((h) => h.from === from && h.sid === data.sid);
  if (data.kind === 'offer') return onOffer(from, data, current, waiting);
  if (data.kind === 'ice') {
    if (current) current.queue.add(data.candidate);
    else waiting?.candidates.push(data.candidate);
  }
  if (data.kind === 'stop') {
    if (current) stopped(current, data.reason);
    if (waiting) dropHeld(from);
  }
}

function onOffer(from, offer, current, waiting) {
  if (current) return answer(current, offer); // 同一次投放重新協商（例如換了網路）
  if (waiting) {
    waiting.offer = offer;
    return signal(from, { kind: 'hold', sid: offer.sid, label: labelOf(from) });
  }
  // 同一台裝置重新開始投放：換掉舊的，留在原本的位置
  const place = shown.indexOf(from);
  if (casts.has(from)) endCast(from, false, undefined, true);
  dropHeld(from);
  if (casts.size >= MAX_LIVE) {
    held.push({ from, sid: offer.sid, offer, candidates: [] });
    signal(from, { kind: 'hold', sid: offer.sid, label: labelOf(from) });
    return drawRoster();
  }
  startCast(from, offer, [], place);
}

function dropHeld(from) {
  const before = held.length;
  held = held.filter((h) => h.from !== from);
  if (held.length !== before) drawRoster();
}

/** place：要放在畫面上的哪一格，-1 是有空位才放 */
function startCast(from, offer, candidates, place = -1) {
  const first = $('stage').hidden;
  const pc = new RTCPeerConnection({ iceServers: ice });
  const tile = $('tile-template').content.firstElementChild.cloneNode(true);
  const video = tile.querySelector('video');
  const me = {
    from, sid: offer.sid, pc, queue: candidateQueue(pc), tile, video, label: labelOf(from),
    startedAt: Date.now(), connected: false, muted: false, lastBeat: 0, beatLate: false, lostAt: 0,
    turned: 0, shape: '', wide: null, on: null,
  };
  casts.set(from, me);
  tile.dataset.label = me.label;
  tile.querySelector('.tag').textContent = `${me.label} 號`;
  tile.onclick = (e) => !e.target.closest('button') && toggleFocus(from);
  tile.querySelector('[data-turn]').onclick = () => manualTurn(me);
  tile.querySelector('[data-close]').onclick = () => endCast(from, true);
  video.addEventListener('resize', () => onResize(me));
  $('tiles').append(tile);
  if (!casts.size) log = [];
  note(me, '開始連線');

  pc.onicecandidate = (e) => e.candidate && signal(from, { kind: 'ice', sid: me.sid, candidate: e.candidate });
  pc.ontrack = (e) => {
    // 盡量不緩衝，讓寫字時筆跡跟得上
    try { e.receiver.jitterBufferTarget = 0; } catch { /* 舊版瀏覽器沒有這個設定 */ }
    video.srcObject = new MediaStream([e.track]);
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    me.channel = e.channel;
    e.channel.onopen = () => tell(me, !!me.small, true);
    e.channel.onmessage = (m) => casts.get(from) === me && onControl(me, JSON.parse(m.data));
  };
  pc.onconnectionstatechange = () => {
    if (casts.get(from) !== me) return;
    const state = pc.connectionState;
    note(me, `連線狀態：${STATE_TEXT[state] ?? state}`);
    if (state === 'connected') {
      if (!me.connected && limit) {
        endsAt ||= Date.now() + limit * 1000;
        room.send({ t: 'started', from });
        startTimer();
      }
      me.connected = true;
      me.lostAt = 0;
    } else if ((state === 'disconnected' || state === 'failed') && !me.lostAt) {
      me.lostAt = Date.now();
    }
    render(me);
  };
  for (const c of candidates) me.queue.add(c);

  const rank = (id) => (wanted.includes(id) ? wanted.indexOf(id) : Infinity);
  if (place >= 0 && place <= shown.length) shown.splice(place, 0, from);
  else if (wanted.includes(from)) shown = [...shown, from].sort((x, y) => rank(x) - rank(y));
  else if (shown.length < capacity()) shown.push(from);
  arrange();
  if (first) {
    // 投放畫面從 QR Code 的位置展開
    swap('stage', () => {
      $('lobby').hidden = true;
      $('stage').hidden = false;
    }, $('qr-card'));
    scene.pause(true);
    stayAwake(true);
    wakeBar();
  }
  render(me);
  answer(me, offer);
}

const STATE_TEXT = { new: '準備', connecting: '連線中', connected: '已連線', disconnected: '中斷', failed: '失敗', closed: '結束' };

async function answer(me, offer) {
  // 協商要一個一個來，避免兩次要求交錯
  me.work = (me.work ?? Promise.resolve()).then(async () => {
    if (casts.get(me.from) !== me) return;
    await me.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await me.queue.flush();
    await me.pc.setLocalDescription(await me.pc.createAnswer());
    signal(me.from, { kind: 'answer', sid: me.sid, n: offer.n, sdp: me.pc.localDescription.sdp, label: me.label });
  }).catch((err) => note(me, `協商失敗：${err.message}`));
}

function onControl(me, data) {
  if (data.kind === 'beat') {
    me.lastBeat = Date.now();
    if (me.beatLate) {
      me.beatLate = false;
      note(me, '投放網頁恢復執行');
    }
  }
  if (data.kind === 'log') note(me, `投放端：${data.text}`, data.at);
  if (data.kind === 'muted') {
    me.muted = data.value;
    render(me);
  }
  if (data.kind === 'facing' && [0, 90, 180, 270].includes(data.angle)) {
    me.facing = { angle: data.angle, landscape: !!data.landscape };
    followIpad(me);
  }
  if (data.kind === 'stop') stopped(me, data.reason);
}

/** 告訴裝置它有沒有顯示在電腦上。沒顯示的先不送畫面；格子小（超過 4 台並排）時降低畫質，省下教室的網路 */
function tell(me, small, force = false) {
  const on = shown.includes(me.from);
  if (!force && me.on === on && me.small === small) return;
  me.on = on;
  me.small = small;
  if (me.channel?.readyState === 'open') me.channel.send(JSON.stringify({ kind: 'show', sid: me.sid, on, small, label: me.label }));
}

/** 投放的裝置主動停止 */
function stopped(me, reason) {
  endCast(me.from);
  if (reason === 'limit') trialOver();
}

/** notify：由電腦端主動結束，要告訴裝置。reason：'limit' 是遊客時間到。replacing：馬上會換成新的連線 */
function endCast(from, notify = false, reason, replacing = false) {
  const me = casts.get(from);
  if (!me) return;
  const { sid, pc, channel } = me;
  if (notify) {
    const end = { kind: 'end', sid, reason };
    signal(from, end);
    // 配對伺服器斷線時，改由兩台裝置之間的通道通知
    if (channel?.readyState === 'open') channel.send(JSON.stringify(end));
  }
  casts.delete(from);
  clearTimeout(me.turnTimer);
  setTimeout(() => pc.close(), 200); // 留一點時間讓訊息送出去
  me.video.srcObject = null;
  me.tile.remove();
  shown = shown.filter((id) => id !== from);
  if (focus === from) focus = null;
  if (replacing) return;
  note(null, `${me.label} 號結束投放`);
  // 有空位就讓排隊的補上
  const next = held.shift();
  if (next) startCast(next.from, next.offer, next.candidates);
  if (casts.size) return arrange();
  backToLobby();
}

function endAll(notify = false, reason) {
  held = [];
  for (const from of [...casts.keys()]) endCast(from, notify, reason, true);
  backToLobby();
}

function backToLobby() {
  clearInterval(timer);
  timer = 0;
  $('timer').hidden = true;
  $('join').hidden = true;
  stayAwake(false);
  drawRoster();
  if ($('stage').hidden) return;
  swap('lobby', () => {
    $('stage').hidden = true;
    $('lobby').hidden = false;
  });
  scene.pause(false);
  setStatus(paired.size ? '投放已結束。裝置還連著，可以再投放一次' : '投放已結束，等待裝置連線', true);
  if (loginExpired) goLogin();
}

/* ---------- 多台的版面 ---------- */

const capacity = () => (layout === 'single' ? 1 : MAX_GRID);

/** 依照 shown 排好畫面，沒顯示的裝置暫停送畫面 */
function arrange() {
  // 換成一次一台、或有裝置離開時，把空位補滿
  shown = shown.filter((id) => casts.has(id)).slice(0, capacity());
  for (const id of casts.keys()) if (shown.length < capacity() && !shown.includes(id)) shown.push(id);
  if (!shown.includes(focus) || shown.length < 2) focus = null;
  // 上次顯示的還連著、還沒重新投放過來，先別蓋掉，等它回來
  const back = wanted.every((id) => shown.includes(id) || !paired.has(id) || (casts.has(id) && shown.length >= capacity()));
  if (casts.size && back) writeSession('shown', (wanted = [...shown]));
  const visible = focus ? [focus] : shown;
  $('tiles').dataset.count = visible.length;
  for (const me of casts.values()) {
    const i = visible.indexOf(me.from);
    me.tile.hidden = i < 0;
    me.tile.style.order = i;
    tell(me, visible.length > 4);
  }
  $('tiles').classList.toggle('many', casts.size > 1);
  $('layout').hidden = casts.size < 2 && layout === 'grid';
  $('layout').textContent = layout === 'grid' ? '一次一台' : '並排顯示';
  $('rotate').hidden = visible.length > 1; // 並排時用每一格自己的「旋轉」
  drawRoster();
}

/** 老師點名：把這台放上電腦。畫面滿了就換掉放大中的、或最早放上去的那一台 */
function pick(from) {
  const waiting = held.find((h) => h.from === from);
  if (waiting) {
    held = held.filter((h) => h !== waiting);
    startCast(from, waiting.offer, waiting.candidates, 0);
    if (layout === 'single' || shown.length > capacity()) shown = [from, ...shown.filter((id) => id !== from)];
    return arrange();
  }
  if (!casts.has(from)) return;
  if (shown.includes(from)) {
    if (layout === 'grid' && shown.length > 1) focus = focus === from ? null : from;
    return arrange();
  }
  if (shown.length >= capacity()) {
    const out = focus ?? shown[0];
    shown = shown.filter((id) => id !== out);
  }
  shown.push(from);
  if (focus) focus = from;
  arrange();
}

function toggleFocus(from) {
  if (layout !== 'grid' || shown.length < 2) return;
  focus = focus === from ? null : from;
  arrange();
}

/** 左下角的名單：每台裝置一個號碼，點了就放上電腦 */
function drawRoster() {
  const items = [
    ...[...casts.values()].map((me) => ({ id: me.from, label: me.label, state: shown.includes(me.from) ? 'on' : 'ready' })),
    ...held.map((h) => ({ id: h.from, label: labelOf(h.from), state: 'held' })),
  ].sort((x, y) => x.label - y.label);
  $('roster').hidden = items.length < 2;
  const title = { on: '在電腦上', ready: '準備好了', held: '排隊中' };
  $('roster').replaceChildren(...items.map(({ id, label, state }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip ${state}`;
    btn.textContent = `${label} 號`;
    btn.title = `${label} 號：${title[state]}`;
    btn.setAttribute('aria-pressed', String(state === 'on'));
    btn.onclick = () => pick(id);
    return btn;
  }));
}

$('layout').onclick = () => {
  layout = layout === 'grid' ? 'single' : 'grid';
  writeSession('layout', layout);
  if (layout === 'single' && focus) shown = [focus, ...shown.filter((id) => id !== focus)];
  focus = null;
  arrange();
};

// 鍵盤按數字，直接叫幾號上台
document.addEventListener('keydown', (e) => {
  if ($('stage').hidden || e.ctrlKey || e.metaKey || e.altKey || !/^[1-9]$/.test(e.key)) return;
  const id = [...labels].find(([, n]) => n === Number(e.key))?.[0];
  if (id && (casts.has(id) || held.some((h) => h.from === id))) pick(id);
});

/** 加入說明放在畫面正中央，給全班看：按按鈕、Esc 或點外面的暗處都能收起來 */
function showJoin(open) {
  $('join').hidden = !open;
  $('join-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('join-close').focus();
}
$('join-toggle').onclick = () => showJoin($('join').hidden);
$('join-close').onclick = () => showJoin(false);
$('join').addEventListener('click', (e) => { if (e.target === $('join')) showJoin(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('join').hidden) showJoin(false); });

/* ---------- 遊客的時間限制 ---------- */

let timer = 0;

/** 之前已經開始計時（例如重新整理、換過代碼）就接著算 */
function setTrial(left) {
  if (limit && left < limit * 1000) endsAt = Date.now() + left;
  else if (limit && [...casts.values()].some((me) => me.connected)) {
    for (const me of casts.values()) if (me.connected) room.send({ t: 'started', from: me.from }); // 剛才的回報沒送到，補送
  } else endsAt = 0;
}

function startTimer() {
  if (timer) return;
  const show = () => {
    const left = endsAt - Date.now();
    if (left <= 0) return trialOver();
    $('timer-left').textContent = Math.ceil(left / 1000);
    $('timer-ring').style.strokeDashoffset = 1 - left / (limit * 1000);
    $('timer').classList.toggle('soon', left <= 10_000);
  };
  show();
  $('timer').hidden = false;
  timer = setInterval(show, 200);
}

function trialOver() {
  endAll(true, 'limit');
  setStatus('試用時間到了', false);
  ask({
    id: 'limit',
    title: '試用時間到了',
    text: `遊客試用只有一次，共 ${duration(limit || 60)}。登入後就沒有時間限制。`,
    yes: '登入',
    no: '看使用教學',
    onYes: goLogin,
    onNo: () => location.replace('/guide'),
  });
}

/* ---------- 投放畫面 ---------- */

function render(me) {
  const { connected, lostAt, muted, startedAt } = me;
  let title = '';
  let text = '';
  if (!connected) {
    title = '正在連線';
    if (Date.now() - startedAt > CONNECT_TIMEOUT_MS) {
      title = '連不上投放的裝置';
      text = relay
        ? '已經試過直接連線和中繼。請確認兩邊都能上網，再重新投放。'
        : '其中一邊的網路可能擋住了直接連線，需要設定中繼伺服器（見 README）。也可以先讓投放的裝置換個網路再試。';
    }
  } else if (lostAt) {
    title = '連線中斷';
    text = '正在等待重新連線。請回到 iPad 或 Chromebook 上的投放網頁。';
  } else if (muted) {
    title = '畫面暫停';
    text = '系統暫停了螢幕分享。請回到 iPad 或 Chromebook 上的投放網頁。';
  }
  const overlay = me.tile.querySelector('.overlay');
  overlay.hidden = !title;
  overlay.querySelector('.overlay-title').textContent = title;
  overlay.querySelector('.overlay-text').textContent = text;
}

/** 資訊面板顯示的那一台：放大中的，或畫面上第一台 */
const main = () => casts.get(focus ?? shown[0]);

setInterval(() => {
  for (const me of casts.values()) check(me);
}, 2000);

async function check(me) {
  if (me.lostAt && Date.now() - me.lostAt > LOST_LIMIT_MS) return endCast(me.from, true);
  if (me.lastBeat && !me.beatLate && Date.now() - me.lastBeat > BEAT_LATE_MS) {
    me.beatLate = true;
    note(me, '投放網頁停止執行（可能切到背景）');
  }
  render(me);
  const stats = [...(await me.pc.getStats()).values()];
  if (casts.get(me.from) !== me) return;
  const inbound = stats.find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
  const transport = stats.find((s) => s.type === 'transport');
  const pair = stats.find((s) => s.id === transport?.selectedCandidatePairId);
  const byId = (id) => stats.find((s) => s.id === id);
  const bytes = inbound?.bytesReceived ?? 0;
  const mbps = ((bytes - (me.bytes ?? 0)) * 8) / 2 / 1e6;
  me.bytes = bytes;

  // 記錄切換 App 時畫面資料有沒有中斷；畫面靜止時資料也會很少，所以只記錄、不跳警告。沒顯示的本來就不送
  const flowing = mbps > 0.002;
  if (me.on && me.connected && me.flowing !== undefined && me.flowing !== flowing) {
    note(me, flowing ? '又收到畫面資料' : '沒有收到新的畫面資料');
  }
  if (me.connected) me.flowing = flowing;
  const codec = byId(inbound?.codecId)?.mimeType;
  if (codec && codec !== me.codec) {
    me.codec = codec;
    note(me, `畫面編碼：${codec.replace('video/', '')}`);
  }

  if ($('info').hidden || main() !== me) return;
  const viaRelay = [pair?.localCandidateId, pair?.remoteCandidateId].some((id) => byId(id)?.candidateType === 'relay');
  showStats({
    '顯示的是': `${me.label} 號`,
    '連著的裝置': `${casts.size} 台${held.length ? `，排隊 ${held.length} 台` : ''}`,
    '連線方式': pair ? (viaRelay ? '經過中繼' : '直接連線') : '—',
    '畫面編碼': me.codec?.replace('video/', '') ?? '—',
    '畫面大小': inbound?.frameWidth ? `${inbound.frameWidth} × ${inbound.frameHeight}` : '—',
    '每秒張數': inbound?.framesPerSecond ?? '—',
    '流量': `${mbps.toFixed(1)} Mbps`,
    '來回延遲': pair?.currentRoundTripTime !== undefined ? `${Math.round(pair.currentRoundTripTime * 1000)} 毫秒` : '—',
    '中繼伺服器': relay ? '已設定' : '未設定',
  });
}

/* ---------- iPad 轉向 ---------- */

// iPadOS 的 Safari 在 iPad 轉向時，送來的畫面不一定會跟著轉。沒有轉的話由這裡補轉；
// iPad 沒辦法回報方向時（網頁在背景），老師可以按「旋轉畫面」。每一格各自記錄：
// turned 是目前轉了幾度（可以超過 360，動畫才會走最近的方向），shape 是上次記錄的畫面比例，wide 是畫面是不是橫的
function turn(me, degrees) {
  me.turned = degrees;
  me.video.style.setProperty('--turn', `${degrees}deg`);
  me.video.classList.toggle('sideways', degrees % 180 !== 0);
}

/** 轉到指定角度，走最近的方向 */
function turnTo(me, target) {
  const diff = (((target - me.turned) % 360) + 360) % 360;
  if (diff) turn(me, me.turned + (diff > 180 ? diff - 360 : diff));
  return diff !== 0;
}
const angleOf = (me) => ((me.turned % 360) + 360) % 360;

/** 等畫面穩定後，依照 iPad 回報的方向補轉 */
function followIpad(me) {
  clearTimeout(me.turnTimer);
  me.turnTimer = setTimeout(() => {
    if (casts.get(me.from) !== me || !me.facing || me.wide === null) return;
    const { angle, landscape } = me.facing;
    if (!me.frozen && landscape === me.wide) {
      me.upright = angle; // 形狀和 iPad 一致，這個角度的畫面是正的
      turnTo(me, 0);
      return;
    }
    // 形狀不一致，代表畫面固定在同一個方向，內容是側躺的。
    // iPad 往左轉（角度增加）時內容會往右倒，所以往回轉；沒看過正的畫面，就當作直放時是正的
    me.frozen = true;
    if (turnTo(me, (me.upright ?? 0) - angle)) note(me, `自動旋轉畫面，目前 ${angleOf(me)} 度`);
  }, TURN_WAIT_MS);
}

function manualTurn(me) {
  if (!me) return;
  turn(me, me.turned + 90);
  note(me, `手動旋轉畫面，目前 ${angleOf(me)} 度`);
}
$('rotate').onclick = () => manualTurn(main());

function onResize(me) {
  const { videoWidth: w, videoHeight: h } = me.video;
  if (!w || !h) return;
  if (me.wide !== w > h) {
    // 送來的畫面自己轉了，不用再補轉
    if (me.wide !== null) turnTo(me, 0);
    me.wide = w > h;
    me.frozen = false;
    followIpad(me);
  }
  // 只在比例改變時記錄，網路慢而縮小畫面不算
  const next = (w / h).toFixed(1);
  if (next === me.shape) return;
  me.shape = next;
  note(me, `收到的畫面是 ${w} × ${h}（${w > h ? '橫向' : '直向'}）`);
}

function showStats(rows) {
  $('stats').replaceChildren(...Object.entries(rows).flatMap(([name, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = value;
    return [dt, dd];
  }));
}

/** me：哪一台的紀錄，多台時加上號碼 */
function note(me, text, at = Date.now()) {
  log.push({ at, text: me && casts.size > 1 ? `${me.label} 號：${text}` : text });
  log = log.slice(-200);
  $('log').replaceChildren(...log.map((item) => {
    const li = document.createElement('li');
    li.textContent = logLine(item);
    return li;
  }));
}
const logLine = ({ at, text }) => `${new Date(at).toLocaleTimeString('zh-TW', { hour12: false })}　${text}`;

// 回報問題：右側的按鈕（投放中藏起來，免得投影在大螢幕上），投放中從「連線資訊」裡的按鈕開
const report = setupFeedback({ page: '電腦', log: () => log.map(logLine) });
$('report').onclick = report;

$('copy-log').onclick = async () => {
  await navigator.clipboard.writeText(log.map(logLine).join('\n'));
  $('copy-log').textContent = '已複製';
  setTimeout(() => ($('copy-log').textContent = '複製紀錄'), 1500);
};
$('info-toggle').onclick = () => {
  $('info').hidden = !$('info').hidden;
  $('info-toggle').setAttribute('aria-expanded', String(!$('info').hidden));
};
$('stop').onclick = () => endAll(true);
$('new-code').onclick = changeCode;

for (const btn of document.querySelectorAll('[data-fullscreen]')) {
  btn.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
}
document.addEventListener('fullscreenchange', () => {
  for (const btn of document.querySelectorAll('[data-fullscreen]')) {
    btn.textContent = document.fullscreenElement ? '離開全螢幕' : '全螢幕';
  }
});

// 滑鼠 3 秒沒動就收起按鈕和游標
let idleTimer = 0;
function wakeBar() {
  $('stage').classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => $('info').hidden && $('stage').classList.add('idle'), 3000);
}
for (const type of ['pointermove', 'pointerdown', 'keydown']) document.addEventListener(type, wakeBar);

// iPad 開首頁多半是要投放，直接帶到投放頁；/?host 可以強制當接收端
if (isTouchApple() && !new URLSearchParams(location.search).has('host')) {
  location.replace('/send' + location.hash);
} else {
  start();
}

/* ---------- 登入 ---------- */

function goLogin() {
  location.replace('/login');
}

async function start() {
  let res;
  try {
    res = await fetch('/api/me');
  } catch {
    return setTimeout(start, 3000); // 網路還沒好，稍後再試
  }
  if (res.status === 401) {
    if (!new URLSearchParams(location.search).has('guest')) return goLogin();
    const trial = await fetch('/api/guest', { method: 'POST' }).catch(() => null);
    if (trial?.status === 403) return goLogin(); // 用過了，登入頁會說明
    if (!trial?.ok) return setTimeout(start, 3000);
    guest = true;
  } else if (!res.ok) {
    return setTimeout(start, 3000);
  } else {
    const me = await res.json();
    $('account-email').textContent = me.email;
    $('account-admin').hidden = !me.admin;
    if (me.feedback) $('account-admin').textContent = `名單與密碼・回報 ${me.feedback} 則`;
  }
  $('account').hidden = guest;
  $('guest').hidden = !guest;
  $('lobby').hidden = false;
  openRoom();
}

$('logout').onclick = async () => {
  const res = await fetch('/api/logout', { method: 'POST' }).catch(() => null);
  // 沒登出成功就要講清楚，不能讓下一個用這台電腦的人接著用
  if (!res?.ok) return setStatus('登出沒有成功，您還在登入中。請再按一次「登出」', false);
  room?.send({ t: 'close-room' });
  writeSession('host', null);
  goLogin();
};
