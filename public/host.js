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
import { qrPath } from './qr.js';

const CONNECT_TIMEOUT_MS = 20_000; // 這麼久還沒連上就提示可能的原因
const LOST_LIMIT_MS = 60_000;      // 斷線這麼久沒恢復就回到等待畫面
const BEAT_LATE_MS = 6_000;        // iPad 網頁每 2 秒報到一次，超過就算暫停執行
const TURN_WAIT_MS = 800;          // iPad 轉向後，等畫面換好大小再決定要不要補轉

const video = $('video');
const stayAwake = keepAwake();
let identity;         // { code, token, key }
let room;             // 與配對伺服器的連線
let ice = [];
let relay = false;
let cast = null;      // 目前的投放：{ from, sid, pc, queue, ... }
let challenger = null; // 投放中又有別台想投：{ from, sid, offer, candidates }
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
        if (!cast) goLogin();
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
  $('qr').setAttribute('viewBox', `0 0 ${size} ${size}`);
  $('qr').firstElementChild.setAttribute('d', path);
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
  if (cast) return;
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
      // iPad 重新整理了網頁，原本的投放就不會再回來
      if (cast?.from === msg.id && msg.fresh) endCast();
      paired.add(msg.id);
      showPaired(msg.fresh);
      break;
    case 'sender-offline':
      paired.delete(msg.id);
      showPaired();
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

function onSignal(from, data) {
  const current = cast?.from === from && cast.sid === data.sid ? cast : null;
  const waiting = challenger?.from === from && challenger.sid === data.sid ? challenger : null;
  if (data.kind === 'offer') return onOffer(from, data, current, waiting);
  if (data.kind === 'ice') {
    if (current) current.queue.add(data.candidate);
    else waiting?.candidates.push(data.candidate);
  }
  if (data.kind === 'stop') {
    if (current) stopped(data.reason);
    if (waiting) dropChallenger();
  }
}

function onOffer(from, offer, current, waiting) {
  if (current) return answer(current, offer); // 同一次投放重新協商（例如換了網路）
  if (waiting) {
    waiting.offer = offer;
    return signal(from, { kind: 'hold', sid: offer.sid });
  }
  if (cast && cast.from !== from) {
    if (challenger) return signal(from, { kind: 'reject', sid: offer.sid });
    challenger = { from, sid: offer.sid, offer, candidates: [] };
    signal(from, { kind: 'hold', sid: offer.sid });
    return ask({
      id: offer.sid,
      title: '要換另一台裝置投放嗎？',
      text: '目前的投放會結束，改成顯示新的裝置。',
      yes: '切換',
      no: '不要',
      onYes() {
        const next = challenger;
        challenger = null;
        if (!next) return;
        endCast(true);
        startCast(next.from, next.offer, next.candidates);
      },
      onNo() {
        signal(from, { kind: 'reject', sid: offer.sid });
        challenger = null;
      },
    });
  }
  endCast();
  startCast(from, offer, []);
}

function dropChallenger() {
  const { sid } = challenger;
  challenger = null;
  closeAsk(sid);
}

function startCast(from, offer, candidates) {
  const pc = new RTCPeerConnection({ iceServers: ice });
  const me = (cast = {
    from, sid: offer.sid, pc, queue: candidateQueue(pc),
    startedAt: Date.now(), connected: false, muted: false, lastBeat: 0, beatLate: false, lostAt: 0,
  });
  log = [];
  shape = '';
  wide = null;
  turn(0);
  note('開始連線');
  pc.onicecandidate = (e) => e.candidate && signal(from, { kind: 'ice', sid: me.sid, candidate: e.candidate });
  pc.ontrack = (e) => {
    // 盡量不緩衝，讓寫字時筆跡跟得上
    try { e.receiver.jitterBufferTarget = 0; } catch { /* 舊版瀏覽器沒有這個設定 */ }
    video.srcObject = new MediaStream([e.track]);
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    me.channel = e.channel;
    e.channel.onmessage = (m) => me === cast && onControl(me, JSON.parse(m.data));
  };
  pc.onconnectionstatechange = () => {
    if (me !== cast) return;
    const state = pc.connectionState;
    note(`連線狀態：${STATE_TEXT[state] ?? state}`);
    if (state === 'connected') {
      if (!me.connected && limit) {
        endsAt ||= Date.now() + limit * 1000;
        room.send({ t: 'started', from });
        startTimer(me);
      }
      me.connected = true;
      me.lostAt = 0;
    } else if ((state === 'disconnected' || state === 'failed') && !me.lostAt) {
      me.lostAt = Date.now();
    }
    render();
  };
  for (const c of candidates) me.queue.add(c);
  // 投放畫面從 QR Code 的位置展開
  swap('stage', () => {
    $('lobby').hidden = true;
    $('stage').hidden = false;
  }, $('qr-card'));
  scene.pause(true);
  stayAwake(true);
  wakeBar();
  render();
  answer(me, offer);
}

const STATE_TEXT = { new: '準備', connecting: '連線中', connected: '已連線', disconnected: '中斷', failed: '失敗', closed: '結束' };

async function answer(me, offer) {
  // 協商要一個一個來，避免兩次要求交錯
  me.work = (me.work ?? Promise.resolve()).then(async () => {
    if (me !== cast) return;
    await me.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await me.queue.flush();
    await me.pc.setLocalDescription(await me.pc.createAnswer());
    signal(me.from, { kind: 'answer', sid: me.sid, n: offer.n, sdp: me.pc.localDescription.sdp });
  }).catch((err) => note(`協商失敗：${err.message}`));
}

function onControl(me, data) {
  if (data.kind === 'beat') {
    me.lastBeat = Date.now();
    if (me.beatLate) {
      me.beatLate = false;
      note('投放網頁恢復執行');
    }
  }
  if (data.kind === 'log') note(`投放端：${data.text}`, data.at);
  if (data.kind === 'muted') {
    me.muted = data.value;
    render();
  }
  if (data.kind === 'facing' && [0, 90, 180, 270].includes(data.angle)) {
    me.facing = { angle: data.angle, landscape: !!data.landscape };
    followIpad(me);
  }
  if (data.kind === 'stop') stopped(data.reason);
}

/** iPad 主動停止 */
function stopped(reason) {
  endCast();
  if (reason === 'limit') trialOver();
}

/** notify：由電腦端主動結束，要告訴 iPad。reason：'limit' 是遊客時間到 */
function endCast(notify = false, reason) {
  if (!cast) return;
  const { from, sid, pc, channel } = cast;
  if (notify) {
    const end = { kind: 'end', sid, reason };
    signal(from, end);
    // 配對伺服器斷線時，改由兩台裝置之間的通道通知
    if (channel?.readyState === 'open') channel.send(JSON.stringify(end));
  }
  clearInterval(cast.timer);
  $('timer').hidden = true;
  cast = null;
  setTimeout(() => pc.close(), 200); // 留一點時間讓訊息送出去
  video.srcObject = null;
  stayAwake(false);
  swap('lobby', () => {
    $('stage').hidden = true;
    $('lobby').hidden = false;
  });
  scene.pause(false);
  setStatus(paired.size ? '投放已結束。裝置還連著，可以再投放一次' : '投放已結束，等待裝置連線', true);
  if (loginExpired) goLogin();
}

/* ---------- 遊客的時間限制 ---------- */

/** 之前已經開始計時（例如重新整理、換過代碼）就接著算 */
function setTrial(left) {
  if (limit && left < limit * 1000) endsAt = Date.now() + left;
  else if (limit && cast?.connected) room.send({ t: 'started', from: cast.from }); // 剛才的回報沒送到，補送
  else endsAt = 0;
}

function startTimer(me) {
  const show = () => {
    const left = endsAt - Date.now();
    if (left <= 0) return trialOver();
    $('timer-left').textContent = Math.ceil(left / 1000);
    $('timer-ring').style.strokeDashoffset = 1 - left / (limit * 1000);
    $('timer').classList.toggle('soon', left <= 10_000);
  };
  show();
  $('timer').hidden = false;
  me.timer = setInterval(show, 200);
}

function trialOver() {
  endCast(true, 'limit');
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

function render() {
  if (!cast) return;
  const { connected, lostAt, muted, startedAt } = cast;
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
  $('overlay').hidden = !title;
  $('overlay-title').textContent = title;
  $('overlay-text').textContent = text;
}

setInterval(async () => {
  const me = cast;
  if (!me) return;
  if (me.lostAt && Date.now() - me.lostAt > LOST_LIMIT_MS) return endCast(true);
  if (me.lastBeat && !me.beatLate && Date.now() - me.lastBeat > BEAT_LATE_MS) {
    me.beatLate = true;
    note('投放網頁停止執行（可能切到背景）');
  }
  render();
  const stats = [...(await me.pc.getStats()).values()];
  if (me !== cast) return;
  const inbound = stats.find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
  const transport = stats.find((s) => s.type === 'transport');
  const pair = stats.find((s) => s.id === transport?.selectedCandidatePairId);
  const byId = (id) => stats.find((s) => s.id === id);
  const bytes = inbound?.bytesReceived ?? 0;
  const mbps = ((bytes - (me.bytes ?? 0)) * 8) / 2 / 1e6;
  me.bytes = bytes;

  // 記錄切換 App 時畫面資料有沒有中斷；畫面靜止時資料也會很少，所以只記錄、不跳警告
  const flowing = mbps > 0.002;
  if (me.connected && me.flowing !== undefined && me.flowing !== flowing) {
    note(flowing ? '又收到畫面資料' : '沒有收到新的畫面資料');
  }
  if (me.connected) me.flowing = flowing;

  if ($('info').hidden) return;
  const viaRelay = [pair?.localCandidateId, pair?.remoteCandidateId].some((id) => byId(id)?.candidateType === 'relay');
  showStats({
    '連線方式': pair ? (viaRelay ? '經過中繼' : '直接連線') : '—',
    '畫面大小': inbound?.frameWidth ? `${inbound.frameWidth} × ${inbound.frameHeight}` : '—',
    '每秒張數': inbound?.framesPerSecond ?? '—',
    '流量': `${mbps.toFixed(1)} Mbps`,
    '來回延遲': pair?.currentRoundTripTime !== undefined ? `${Math.round(pair.currentRoundTripTime * 1000)} 毫秒` : '—',
    '中繼伺服器': relay ? '已設定' : '未設定',
  });
}, 2000);

/* ---------- iPad 轉向 ---------- */

// iPadOS 的 Safari 在 iPad 轉向時，送來的畫面不一定會跟著轉。沒有轉的話由這裡補轉；
// iPad 沒辦法回報方向時（網頁在背景），老師可以按「旋轉畫面」
let turned = 0;   // 目前轉了幾度，可以超過 360，動畫才會走最近的方向
let shape = '';   // 上次記錄的畫面比例
let wide = null;  // 收到的畫面是不是橫的，還沒收到是 null

function turn(degrees) {
  turned = degrees;
  video.style.setProperty('--turn', `${turned}deg`);
  video.classList.toggle('sideways', turned % 180 !== 0);
}

/** 轉到指定角度，走最近的方向 */
function turnTo(target) {
  const diff = (((target - turned) % 360) + 360) % 360;
  if (diff) turn(turned + (diff > 180 ? diff - 360 : diff));
  return diff !== 0;
}

/** 等畫面穩定後，依照 iPad 回報的方向補轉 */
function followIpad(me) {
  clearTimeout(me.turnTimer);
  me.turnTimer = setTimeout(() => {
    if (me !== cast || !me.facing || wide === null) return;
    const { angle, landscape } = me.facing;
    if (!me.frozen && landscape === wide) {
      me.upright = angle; // 形狀和 iPad 一致，這個角度的畫面是正的
      turnTo(0);
      return;
    }
    // 形狀不一致，代表畫面固定在同一個方向，內容是側躺的。
    // iPad 往左轉（角度增加）時內容會往右倒，所以往回轉；沒看過正的畫面，就當作直放時是正的
    me.frozen = true;
    if (turnTo((me.upright ?? 0) - angle)) note(`自動旋轉畫面，目前 ${((turned % 360) + 360) % 360} 度`);
  }, TURN_WAIT_MS);
}

$('rotate').onclick = () => {
  turn(turned + 90);
  note(`手動旋轉畫面，目前 ${((turned % 360) + 360) % 360} 度`);
};
video.addEventListener('resize', () => {
  const { videoWidth: w, videoHeight: h } = video;
  if (!w || !h) return;
  if (wide !== w > h) {
    // 送來的畫面自己轉了，不用再補轉
    if (wide !== null) turnTo(0);
    wide = w > h;
    if (cast) {
      cast.frozen = false;
      followIpad(cast);
    }
  }
  // 只在比例改變時記錄，網路慢而縮小畫面不算
  const next = (w / h).toFixed(1);
  if (next === shape) return;
  shape = next;
  note(`收到的畫面是 ${w} × ${h}（${w > h ? '橫向' : '直向'}）`);
});

function showStats(rows) {
  $('stats').replaceChildren(...Object.entries(rows).flatMap(([name, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = value;
    return [dt, dd];
  }));
}

function note(text, at = Date.now()) {
  log.push({ at, text });
  log = log.slice(-100);
  $('log').replaceChildren(...log.map((item) => {
    const li = document.createElement('li');
    li.textContent = logLine(item);
    return li;
  }));
}
const logLine = ({ at, text }) => `${new Date(at).toLocaleTimeString('zh-TW', { hour12: false })}　${text}`;

$('copy-log').onclick = async () => {
  await navigator.clipboard.writeText(log.map(logLine).join('\n'));
  $('copy-log').textContent = '已複製';
  setTimeout(() => ($('copy-log').textContent = '複製紀錄'), 1500);
};
$('info-toggle').onclick = () => {
  $('info').hidden = !$('info').hidden;
  $('info-toggle').setAttribute('aria-expanded', String(!$('info').hidden));
};
$('stop').onclick = () => endCast(true);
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
