/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 電腦端和 iPad 端共用：產生代碼、維持與配對伺服器的連線

export const $ = (id) => document.getElementById(id);

export function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
}

export const formatCode = (code) => `${code.slice(0, 3)} ${code.slice(3)}`;

/** 60 → 「1 分鐘」，45 → 「45 秒」 */
export const duration = (seconds) => (seconds % 60 ? `${seconds} 秒` : `${seconds / 60} 分鐘`);

// iPad 的 Safari 會自稱是 Mac，要靠觸控點數分辨
export const isTouchApple = () =>
  /iPad|iPhone/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const isChromebook = () => /\bCrOS\b/.test(navigator.userAgent);

/** iPad 上不是 Safari 的瀏覽器（Chrome、Edge、LINE 內建的瀏覽器等），回傳它的名字。這些一切到背景就會停止投放 */
export function otherAppleBrowser() {
  if (!isTouchApple()) return '';
  const ua = navigator.userAgent;
  const names = { CriOS: 'Chrome', EdgiOS: 'Edge', FxiOS: 'Firefox', OPT: 'Opera', GSA: 'Google App', Line: 'LINE', FBAN: 'Facebook', Instagram: 'Instagram' };
  for (const [mark, name] of Object.entries(names)) if (new RegExp(`\\b${mark}\\b`).test(ua)) return name;
  return /Version\/[\d.]+.* Safari\//.test(ua) ? '' : '這個瀏覽器';
}

/** 這台裝置固定的通行碼：同一台 iPad 重新掃碼時，電腦認得出來，不用再按一次允許 */
export function deviceToken() {
  try {
    let token = localStorage.getItem('device');
    if (!/^[\w-]{22}$/.test(token ?? '')) localStorage.setItem('device', (token = randomToken()));
    return token;
  } catch {
    return randomToken(); // 瀏覽器不給存資料時，每次都當成新裝置
  }
}

export function readSession(name) {
  try {
    return JSON.parse(sessionStorage.getItem(name));
  } catch {
    return null;
  }
}
export function writeSession(name, value) {
  if (value) sessionStorage.setItem(name, JSON.stringify(value));
  else sessionStorage.removeItem(name);
}

// 螢幕不要自動關閉。分頁切到背景時系統會收回，回來要重新申請
export function keepAwake() {
  let lock = null;
  let wanted = false;
  const request = async () => {
    if (!wanted || document.visibilityState !== 'visible') return;
    try {
      lock = await navigator.wakeLock?.request('screen');
      if (!wanted) lock?.release();
    } catch {
      // 低電量模式等情況會被拒絕，不影響投放
    }
  };
  document.addEventListener('visibilitychange', request);
  return (on) => {
    if (wanted === on) return;
    wanted = on;
    if (on) request();
    else lock?.release();
  };
}

// 伺服器主動關閉、不必重連的原因（對應 src/worker.js 的 CLOSE）
const FATAL = { 4001: 'replaced', 4003: 'denied', 4004: 'not-found', 4009: 'taken', 4010: 'login', 4011: 'trial', 4029: 'busy' };
const PING_MS = 20_000;
const DEAD_MS = 45_000;

/**
 * 連到房間並自動重連。
 * hello(fresh)：連上後的第一則訊息；fresh 代表這個頁面第一次連上（不是斷線重連）。
 */
export function connectRoom({ code, role, guest = false, hello, onMessage, onOffline, onFatal }) {
  let ws = null;
  let stopped = false;
  let fresh = true;
  let tries = 0;
  let retryTimer = 0;
  let lastHeard = 0;

  function open() {
    clearTimeout(retryTimer);
    const url = new URL(`/api/room/${code}?role=${role}${guest ? '&guest' : ''}`, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = (ws = new WebSocket(url));
    lastHeard = Date.now();
    sock.onopen = () => sock.send(JSON.stringify(hello(fresh)));
    sock.onmessage = (e) => {
      if (sock !== ws) return;
      lastHeard = Date.now();
      if (e.data === 'pong') return;
      tries = 0;
      fresh = false;
      onMessage(JSON.parse(e.data));
    };
    sock.onclose = (e) => sock === ws && dropped(e.code);
  }

  function dropped(closeCode) {
    ws = null;
    if (stopped) return;
    if (FATAL[closeCode]) {
      close();
      onFatal(FATAL[closeCode]);
      return;
    }
    onOffline();
    retryTimer = setTimeout(open, Math.min(10_000, 500 * 2 ** tries++));
  }

  function check(limit) {
    if (stopped || !ws) return;
    if (Date.now() - lastHeard > limit) {
      const dead = ws;
      dropped(0);
      dead.close();
    } else if (ws.readyState === WebSocket.OPEN) {
      ws.send('ping');
    }
  }

  // 從背景回來或網路恢復時，不等下一次心跳，馬上確認連線還在不在
  function wake() {
    if (stopped || document.visibilityState !== 'visible') return;
    if (!ws) return open();
    check(DEAD_MS);
    setTimeout(() => check(3500), 3000);
  }

  function close() {
    stopped = true;
    clearTimeout(retryTimer);
    clearInterval(pinger);
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
    const sock = ws;
    ws = null;
    sock?.close();
  }

  const pinger = setInterval(() => check(DEAD_MS), PING_MS);
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  open();

  return {
    close,
    send(msg) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(msg));
      return true;
    },
  };
}

// 對方的 ICE 候選可能比 SDP 先到，先排隊，等 SDP 設定好再一起加
export function candidateQueue(pc) {
  const waiting = [];
  return {
    async add(candidate) {
      if (!pc.remoteDescription) waiting.push(candidate);
      else await pc.addIceCandidate(candidate).catch(() => {});
    },
    async flush() {
      for (const c of waiting.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    },
  };
}
