/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 投放端（iPad、Chromebook）：擷取螢幕，送到電腦
import {
  $, candidateQueue, connectRoom, deviceToken, duration, formatCode, isChromebook, isTouchApple, keepAwake,
  otherAppleBrowser, randomToken, readSession, writeSession,
} from './common.js';
import { setupFeedback } from './feedback.js';
import { backdrop, confetti, pointerGlow } from './fx.js';

const MAX_EDGE = 1920;             // 長邊最多送 1920 像素，文字清楚又不會太吃網路
const MAX_BITRATE = 8_000_000;
const SMALL_EDGE = 1280;           // 電腦上超過 4 台並排時，每格只有三分之一寬，送小一點就夠
const SMALL_BITRATE = 2_500_000;
const ANSWER_TIMEOUT_MS = 8_000;
const DISCONNECT_GRACE_MS = 4_000; // 短暫中斷常會自己恢復，先等一下
const SLOW_CONNECT_MS = 20_000;
const LIMIT_GRACE_S = 2;           // 時間到由電腦端結束；電腦沒有動作的話，多等這麼久就自己停

// 先幫忙停在「整個螢幕」，切換 App 才看得到。Chromebook 可以選整個螢幕、視窗或分頁；
// iPadOS 的「螢幕共享」預設只勾 Safari，有沒有照這個提示改，要看系統版本
const CAPTURE = { video: { displaySurface: 'monitor' }, monitorTypeSurfaces: 'include' };

const stayAwake = keepAwake();
let pairing = null;   // { code, token, key? }
let room = null;
let accepted = false; // 電腦已允許，可以交換連線資訊
let ice = [];
let stream = null;
let peer = null;      // { sid, pc, queue, channel, n, ... }
let startedAt = 0;
let limit = 0;        // 電腦是遊客身分時，試用總共幾秒；0 是不限
let endsAt = 0;       // 試用什麼時候結束，還沒開始計時是 0
let current = '';     // 目前顯示的畫面
let greeted = false;  // 這次配對已經放過彩帶

const scene = backdrop();
pointerGlow();

/* ---------- 畫面切換 ---------- */

function show(view) {
  current = view;
  for (const el of document.querySelectorAll('[data-view]')) el.hidden = el.dataset.view !== view;
  scene.pause(view === 'casting'); // 投放時把力氣留給影像
}
function showBusy(title, text = '', check = '') {
  $('busy-check').textContent = check;
  $('busy-check').hidden = !check;
  $('busy-title').textContent = title;
  $('busy-text').textContent = text;
  show('busy');
}
function showReady(message = '') {
  $('ready-code').textContent = `電腦代碼 ${formatCode(pairing.code)}`;
  $('ready-message').textContent = message;
  show('ready');
  if (greeted || message) return;
  greeted = true; // 剛配對成功，放一次彩帶
  const r = $('tick').getBoundingClientRect();
  confetti(r.left + r.width / 2, r.top + r.height / 2, 70);
}
function showCodeForm(error = '') {
  $('code-error').textContent = error;
  $('code-input').setAttribute('aria-invalid', String(!!error));
  paintCells();
  show('code');
  if (error) $('code-input').select();
}
// 把輸入框裡的數字畫到六個格子上
function paintCells() {
  const digits = $('code-input').value.replace(/\D/g, '');
  $('cells').querySelectorAll('span').forEach((cell, i) => {
    const digit = digits[i] ?? '';
    if (cell.textContent !== digit) {
      cell.textContent = digit;
      cell.classList.toggle('filled', !!digit);
    }
    cell.classList.toggle('active', i === Math.min(digits.length, 5));
  });
}
function showUnsupported(title, text) {
  $('unsupported-title').textContent = title;
  $('unsupported-text').textContent = text;
  show('unsupported');
}

/* ---------- 配對 ---------- */

function pair(next) {
  room?.close();
  accepted = false;
  greeted = false;
  pairing = next;
  writeSession('sender', next);
  showBusy('正在連線');
  room = connectRoom({
    code: next.code,
    role: 'sender',
    hello: (fresh) => ({ t: 'join', token: next.token, key: next.key, fresh }),
    onMessage,
    onOffline() {
      accepted = false;
      if (!stream) showBusy('正在連線', '網路不穩，正在重試。');
    },
    onFatal(reason) {
      accepted = false;
      if (reason === 'trial') return trialOver();
      if (stream) stopCast('', undefined, `和伺服器的連線被關閉（${reason}）`);
      writeSession('sender', null);
      showCodeForm({
        'not-found': '找不到這個代碼。請確認電腦上的投放網頁還開著，代碼沒有換過。',
        denied: '電腦端沒有允許這次連線。',
        busy: '同時要求連線的裝置太多，請稍後再試。',
        replaced: '這個投放頁已在另一個分頁開啟。',
      }[reason] ?? '連線被關閉，請重新輸入代碼。');
    },
  });
}

function leave() {
  if (stream) stopCast('', undefined, '按了換一台電腦');
  room?.close();
  room = null;
  accepted = false;
  writeSession('sender', null);
  $('code-input').value = '';
  showCodeForm();
}

function onMessage(msg) {
  switch (msg.t) {
    case 'waiting':
      showBusy('等待電腦允許', '電腦上的號碼和這裡一樣，再按「允許」。', msg.check);
      break;
    case 'accepted':
      accepted = true;
      ice = msg.ice;
      limit = msg.limit;
      $('ready-limit').hidden = $('cast-limit').hidden = !limit;
      if (limit && msg.left < limit * 1000) endsAt = Date.now() + msg.left;
      else if (limit && peer?.pc.connectionState === 'connected') room.send({ t: 'started' }); // 剛才的回報沒送到，補送
      else endsAt = 0;
      $('ready-limit').textContent = `這台電腦是遊客試用，只有一次，共 ${duration(limit)}。`;
      if (!stream) showReady();
      else if (!peer) openPeer();
      else if (peer.pc.connectionState !== 'connected') {
        peer.held = false; // 排隊中斷線又連上：重新報名，電腦會再排一次
        negotiate(peer, true);
      }
      break;
    case 'host-online':
      // 電腦重新整理了網頁，要重新建立連線；只是短暫斷線就不用
      if (msg.fresh && stream) openPeer();
      break;
    case 'trial':
      endsAt = Math.min(endsAt || Infinity, Date.now() + msg.left); // 伺服器記的時間，只會提早
      break;
    case 'signal':
      if (msg.data && typeof msg.data === 'object') onSignal(msg.data);
      break;
  }
}

$('code-input').addEventListener('input', (e) => {
  const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
  e.target.value = digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
  $('code-error').textContent = '';
  e.target.removeAttribute('aria-invalid');
  paintCells();
});
$('code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('code-input').value.replace(/\D/g, '');
  if (code.length !== 6) return showCodeForm('請輸入電腦上的 6 個數字。');
  pair({ code, token: deviceToken() });
});
for (const btn of document.querySelectorAll('[data-leave]')) btn.onclick = leave;

/* ---------- 擷取螢幕 ---------- */

$('start').onclick = async () => {
  $('start').disabled = true;
  let captured;
  try {
    // 一定要在點按的當下直接呼叫，前面不能有 await，否則 Safari 會拒絕
    captured = await navigator.mediaDevices.getDisplayMedia(CAPTURE);
  } catch (err) {
    return showReady(
      err.name === 'NotAllowedError' || err.name === 'AbortError'
        ? '還沒有開始投放。請再按一次「開始投放」，並允許分享螢幕。'
        : `這台裝置沒辦法擷取螢幕（${err.name}）。`,
    );
  } finally {
    $('start').disabled = false;
  }
  const [track] = captured.getVideoTracks();
  if (!track) return showReady('沒有取得螢幕畫面，請再試一次。');

  stream = captured;
  startedAt = Date.now();
  logs.length = 0;
  track.contentHint = 'detail'; // 優先保持文字清楚
  track.onended = () => {
    if (stream === captured) stopCast('投放已經停止。要繼續請再按一次。', undefined, `系統停止了螢幕分享${document.hidden ? '（網頁在背景）' : ''}`);
  };
  track.onmute = () => setMuted(true);
  track.onunmute = () => setMuted(false);
  const { width, height, frameRate } = track.getSettings();
  note(`擷取到螢幕 ${width ?? '?'}×${height ?? '?'}，${frameRate ?? '?'} fps`);
  stayAwake(true);
  tick();
  show('casting');
  setCastStatus('正在連線', '');
  if (accepted) openPeer(); // 還沒連上伺服器的話，等 accepted 訊息再開始
};

/** reason：'limit' 是遊客時間到，電腦端會跟著顯示說明。why：記在紀錄裡，查問題用 */
function stopCast(message = '', reason, why = '') {
  if (!stream) return;
  if (why) note(`停止投放：${why}`);
  const captured = stream;
  stream = null;
  if (peer) {
    control({ kind: 'stop', reason });
    signal({ kind: 'stop', sid: peer.sid, reason });
    closePeer();
  }
  for (const t of captured.getTracks()) t.stop();
  stayAwake(false);
  if (accepted) showReady(message);
  else showBusy('正在連線', '網路不穩，正在重試。');
}

function setMuted(value) {
  note(value ? '系統暫停了螢幕畫面' : '系統恢復了螢幕畫面');
  control({ kind: 'muted', value });
}

/* ---------- WebRTC ---------- */

const signal = (data) => accepted && room.send({ t: 'signal', data });

function closePeer() {
  clearTimeout(peer.answerTimer);
  clearTimeout(peer.graceTimer);
  clearInterval(peer.beat);
  const { pc } = peer;
  peer = null;
  // 留一點時間讓「停止」訊息送出去
  setTimeout(() => pc.close(), 200);
}

function openPeer() {
  if (peer) closePeer();
  const pc = new RTCPeerConnection({ iceServers: ice });
  const me = (peer = { sid: randomToken(), pc, queue: candidateQueue(pc), n: 0, openedAt: Date.now(), everConnected: false });

  const transceiver = pc.addTransceiver(stream.getVideoTracks()[0], { direction: 'sendonly', streams: [stream] });
  preferH264(transceiver);
  me.channel = pc.createDataChannel('control');
  me.channel.onmessage = (e) => onSignal(JSON.parse(e.data));
  me.channel.onopen = () => {
    for (const item of logs) control(item);
    control({ kind: 'muted', value: stream?.getVideoTracks()[0].muted ?? false });
    sentAngle = null;
    checkFacing(true);
    me.beat = setInterval(() => {
      control({ kind: 'beat' });
      checkFacing(!document.hidden);
    }, 2000);
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && me === peer) signal({ kind: 'ice', sid: me.sid, candidate: e.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (me !== peer) return;
    clearTimeout(me.graceTimer);
    switch (pc.connectionState) {
      case 'connected':
        me.everConnected = true;
        if (limit) {
          endsAt ||= Date.now() + limit * 1000;
          room.send({ t: 'started' });
        }
        castStatus(me);
        break;
      case 'disconnected':
        setCastStatus('連線不穩', '正在重新連線。');
        me.graceTimer = setTimeout(() => negotiate(me, true), DISCONNECT_GRACE_MS);
        break;
      case 'failed':
        setCastStatus('連線中斷', '正在重新連線。');
        me.graceTimer = setTimeout(() => negotiate(me, true), 1000);
        break;
    }
  };
  negotiate(me, false);
}

async function negotiate(me, iceRestart) {
  if (me !== peer || me.held || !accepted) return; // 沒連上伺服器時，等 accepted 再來
  clearTimeout(me.answerTimer);
  const n = ++me.n;
  try {
    const offer = await me.pc.createOffer({ iceRestart });
    if (me !== peer || n !== me.n) return;
    await me.pc.setLocalDescription(offer);
    if (me !== peer || n !== me.n) return;
    signal({ kind: 'offer', sid: me.sid, n, sdp: me.pc.localDescription.sdp });
    me.answerTimer = setTimeout(() => negotiate(me, true), ANSWER_TIMEOUT_MS);
  } catch (err) {
    note(`協商失敗：${err.message}`);
  }
}

async function onSignal(data) {
  const me = peer;
  if (!me || data.sid !== me.sid) return;
  switch (data.kind) {
    case 'answer':
      showLabel(data.label);
      if (data.n !== me.n || me.pc.signalingState !== 'have-local-offer') return; // 過期的回覆
      clearTimeout(me.answerTimer);
      me.held = false;
      try {
        await me.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        await me.queue.flush();
        await tune(me.pc);
      } catch (err) {
        note(`連線設定失敗：${err.message}`);
      }
      break;
    case 'ice':
      me.queue.add(data.candidate);
      break;
    case 'hold':
      clearTimeout(me.answerTimer);
      me.held = true;
      showLabel(data.label);
      setCastStatus('排隊中', '電腦上的畫面滿了。輪到你，或老師點你的號碼時，畫面就會出現在電腦上。');
      break;
    case 'show':
      showLabel(data.label);
      setShown(me, !!data.on, !!data.small);
      break;
    case 'reject':
      stopCast('老師沒有選這個畫面。', undefined, '電腦沒有選這台');
      break;
    case 'end':
      if (data.reason === 'limit') return trialOver();
      stopCast('電腦端結束了投放。');
      break;
  }
}

// 優先用 H.264：每台 iPad、Chromebook 都有硬體編碼，省電又不燙。
// iPadOS 27.3 的 Safari 加了 AV1 軟體編碼，iPad 9 沒有 AV1 硬體，選到的話要用處理器硬算
function preferH264(transceiver) {
  const codecs = RTCRtpSender.getCapabilities?.('video')?.codecs;
  if (!codecs || !transceiver.setCodecPreferences) return;
  const rank = (c) => (/h264/i.test(c.mimeType) ? 0 : /av1/i.test(c.mimeType) ? 2 : 1);
  try {
    transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
  } catch (err) {
    note(`沒辦法指定編碼：${err.message}`);
  }
}

// iPad 螢幕像素很多，縮到長邊 1920 再送，並優先保住清晰度。電腦上的格子小時再縮小一些
async function tune(pc) {
  const small = peer?.pc === pc && peer.small;
  const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
  const params = sender?.getParameters();
  if (!params?.encodings?.length) return;
  const { width = 0, height = 0 } = sender.track.getSettings();
  params.degradationPreference = 'maintain-resolution';
  params.encodings[0].maxBitrate = small ? SMALL_BITRATE : MAX_BITRATE;
  params.encodings[0].scaleResolutionDownBy = Math.max(1, Math.max(width, height) / (small ? SMALL_EDGE : MAX_EDGE));
  await sender.setParameters(params).catch((err) => note(`畫質設定沒有套用：${err.message}`));
}

/** 電腦上畫面滿了的時候，沒顯示的裝置先不送畫面，省下教室的網路；連線還在，老師一點就換上 */
async function setShown(me, on, small) {
  if (me.small !== small) {
    me.small = small;
    if (on && me.paused === false) await tune(me.pc);
  }
  if (me.paused === !on) return castStatus(me);
  me.paused = !on;
  const { sender } = me.pc.getTransceivers().find((t) => t.receiver.track.kind === 'video') ?? {};
  try {
    await sender?.replaceTrack(on ? stream?.getVideoTracks()[0] ?? null : null);
    if (on) await tune(me.pc);
  } catch (err) {
    note(`切換畫面失敗：${err.message}`);
  }
  note(on ? '電腦開始顯示這台' : '電腦先顯示別台，這台排隊中');
  castStatus(me);
}
function castStatus(me) {
  if (me !== peer || me.pc.connectionState !== 'connected') return;
  if (me.paused) setCastStatus('排隊中', '老師正在看別人的畫面。點到你的號碼時，畫面就會出現在電腦上。');
  else setCastStatus('正在投放', castHint());
}

/* ---------- 狀態與紀錄 ---------- */

const logs = [];

setupFeedback({
  page: '投放',
  log: () => logs.map(({ at, text }) => `${new Date(at).toLocaleTimeString('zh-TW', { hour12: false })}　${text}`),
});

function note(text) {
  const item = { kind: 'log', text, at: Date.now() };
  logs.push(item);
  control(item);
}
/* ---------- iPad 轉向 ---------- */

// Safari 送出的畫面不會跟著 iPad 轉，所以把方向告訴電腦，由電腦決定要不要補轉。
// 這裡是 iPad 從直放往左（逆時針）轉了幾度。不要用 screen.orientation.angle：iPad 橫放時它是 0、直放是 90，和 iPhone 相反
const PAD_ANGLES = { 'portrait-primary': 0, 'landscape-primary': 90, 'portrait-secondary': 180, 'landscape-secondary': 270 };
let sentAngle = null;  // 已經告訴電腦的角度
let maybeAngle = null; // 查到不一樣的角度，等下一次再確認

/** sure：網頁正在顯示，角度可信。在背景查到的要連續兩次一樣才算，系統切換 App 時角度可能會閃一下 */
function checkFacing(sure) {
  if (!stream || !isTouchApple() || !screen.orientation) return;
  const { type } = screen.orientation;
  const angle = PAD_ANGLES[type];
  if (angle === sentAngle) return void (maybeAngle = null);
  if (!sure && angle !== maybeAngle) return void (maybeAngle = angle);
  if (peer?.channel?.readyState !== 'open') return; // 連上時會再送一次
  const { displaySurface = 'monitor' } = stream.getVideoTracks()[0].getSettings();
  const landscape = type.startsWith('landscape');
  sentAngle = angle;
  maybeAngle = null;
  note(`iPad 是${landscape ? '橫向' : '直向'}（${type}）${document.hidden ? '（在背景查到）' : ''}${displaySurface === 'monitor' ? '' : `（分享的不是整個螢幕：${displaySurface}）`}`);
  // 只分享單一視窗時，視窗的形狀和 iPad 的方向無關
  if (displaySurface === 'monitor') control({ kind: 'facing', angle, landscape });
}
screen.orientation?.addEventListener('change', () => checkFacing(true));

function control(msg) {
  if (peer?.channel?.readyState === 'open') peer.channel.send(JSON.stringify(msg));
}
/** 只分享視窗或分頁時，切到別的 App 電腦看不到，要說清楚 */
function castHint() {
  const { displaySurface } = stream?.getVideoTracks()[0]?.getSettings() ?? {};
  if (displaySurface === 'window' || displaySurface === 'browser') {
    const what = displaySurface === 'window' ? '視窗' : isChromebook() ? '分頁' : '網頁';
    return `現在只分享這個${what}，切到別的 App 時就會停止。要分享全部，請按「停止投放」再重新投放，選「整個螢幕」。`;
  }
  if (isChromebook()) return '現在可以切換到其他 App。請留意電腦畫面有沒有跟著動。';
  return '成功了！按 Home 鍵回到桌面（沒有 Home 鍵就從底部往上滑），就可以去做作業了，電腦畫面會跟著動。';
}
/** 電腦幫每台裝置編的號碼，老師可以叫「3 號」 */
function showLabel(n) {
  if (!Number.isInteger(n) || n < 1) return;
  $('cast-label').textContent = `你是 ${n} 號`;
  $('cast-label').hidden = false;
}
function setCastStatus(status, text) {
  $('cast-status').textContent = status;
  $('cast-text').textContent = text;
}

/** 試用用完了，這台電腦和這台 iPad 都不能再用遊客身分投放 */
function trialOver() {
  if (stream) stopCast('', 'limit', '遊客試用時間到');
  room?.close();
  room = null;
  accepted = false;
  writeSession('sender', null);
  $('code-input').value = '';
  $('over-text').textContent = `每台電腦、每台投放的裝置都只能試用一次，共 ${duration(limit || 60)}。請先在電腦上登入，再重新連線。`;
  show('over');
}

function tick() {
  let s = Math.floor((Date.now() - startedAt) / 1000);
  if (limit) {
    const left = endsAt ? Math.ceil((endsAt - Date.now()) / 1000) : limit;
    if (left <= -LIMIT_GRACE_S) return trialOver();
    s = Math.max(0, left); // 遊客顯示倒數
  }
  const pad = (n) => String(n).padStart(2, '0');
  $('cast-time').textContent = (s >= 3600 ? `${Math.floor(s / 3600)}:` : '') + `${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  if (stream && peer && !peer.everConnected && !peer.held && Date.now() - peer.openedAt > SLOW_CONNECT_MS) {
    setCastStatus('還連不上電腦', '網路可能擋住了連線。可以停止後換個網路再試。');
  }
}
setInterval(() => stream && tick(), 1000);

document.addEventListener('visibilitychange', () => {
  if (stream) note(document.hidden ? '離開投放網頁，切到背景' : '回到投放網頁');
  if (!document.hidden) checkFacing(true);
});
document.addEventListener('freeze', () => stream && note('系統把投放網頁凍結了'));
document.addEventListener('resume', () => stream && note('投放網頁從凍結恢復'));
window.addEventListener('pagehide', (e) => {
  if (stream && !e.persisted) stopCast('', undefined, '投放網頁被關閉或重新載入');
});
$('stop').onclick = () => stopCast('投放已經停止。', undefined, '按了「停止投放」');

/* ---------- 開始 ---------- */

// QR Code 網址：/send#代碼.通行碼。讀完就從網址列移除，避免被截圖或分享出去
function readLink() {
  const match = location.hash.match(/^#(\d{6})\.([\w-]{22})$/);
  if (!match) return null;
  history.replaceState(null, '', location.pathname);
  return { code: match[1], key: match[2], token: deviceToken() };
}

// 依裝置換成合適的說明，HTML 裡寫的是 iPad 的版本
if (isChromebook()) {
  $('code-intro').textContent = 'Chromebook 不用登入，輸入代碼就能連線。';
  $('code-note').textContent = '代碼在電腦的投放網頁上。輸入後，到電腦上按「允許」。';
  $('ready-steps').hidden = true;
  $('ready-note').textContent = '接著會詢問要分享什麼，請選「整個螢幕」，點一下畫面的縮圖，再按「分享」。通知也會出現在電腦上，建議先開啟勿擾模式。';
}

function start() {
  if (!window.isSecureContext) {
    return showUnsupported('請改用 https 開啟', '瀏覽器只允許在安全連線（https）的網頁擷取螢幕。');
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return isTouchApple()
      ? showUnsupported('這台 iPad 要先更新系統', '網頁投放需要 iPadOS 27 以上，並用 Safari 開啟。請到「設定」→「一般」→「軟體更新」查看。')
      : showUnsupported('這個瀏覽器不能投放畫面', '請用 iPadOS 27 以上的 Safari，或 Chromebook、電腦上的 Chrome 開啟這個網頁。');
  }
  const browser = otherAppleBrowser();
  if (browser && !readSession('any-browser')) return askForSafari(browser);
  const saved = readLink() ?? readSession('sender');
  if (saved) pair(saved);
  else showCodeForm();
}

// iPad 上只有 Safari 能在切換到其他 App 後繼續投放。先不配對，把整個網址（含通行碼）交給 Safari
function askForSafari(browser) {
  const url = location.href;
  $('browser-title').textContent = '請改用 Safari 投放';
  $('browser-text').textContent = `用${browser === '這個瀏覽器' ? '' : ' '}${browser}${browser === '這個瀏覽器' ? '' : ' '}投放時，一切換到其他 App 就會停止。Safari 可以繼續投放。`;
  $('open-safari').href = `x-safari-${url}`;
  $('copy-url').onclick = async () => {
    const ok = await navigator.clipboard.writeText(url).then(() => true, () => false);
    $('browser-message').textContent = ok ? '已複製。請打開 Safari，貼到網址列。' : `複製不了，請打開 Safari，輸入 ${location.host}`;
  };
  $('use-anyway').onclick = () => {
    writeSession('any-browser', true);
    start();
  };
  show('browser');
}

window.addEventListener('hashchange', () => {
  if (current === 'browser') return start(); // 又掃了一次，換成新的網址
  const link = readLink();
  if (!link) return;
  if (stream) stopCast('', undefined, '掃了另一個 QR Code');
  pair(link);
});
start();
