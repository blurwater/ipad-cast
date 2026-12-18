/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 回報問題：
//   畫面右側固定一個回報按鈕，按下去先把目前看到的畫面截圖，再跳出視窗寫遇到什麼問題。
//   送出時附上截圖、網址路徑、裝置、最近的程式錯誤，以及這一頁的連線紀錄；只有管理員在「名單與密碼」頁看得到。
//   學生投放的畫面（video）和加入用的 QR Code 不會截進去。
// 截圖用 vendor/html2canvas.min.js（MIT），第一次按才載入，不拖慢開網頁。
// 伺服器那邊在 src/feedback.js，類型的代號兩邊要一致。

export const KINDS = [
  { id: 'bug', label: '畫面壞掉或按了沒反應' },
  { id: 'cast', label: '投不上去或畫面停住' },
  { id: 'confused', label: '不知道怎麼用' },
  { id: 'idea', label: '我有建議' },
];
const SHOT_MAX = 220_000; // 截圖 data URL 最多 22 萬字（約 160KB），伺服器上限 30 萬

// 最近的程式錯誤，從這個檔載入後開始記
const errors = [];
const keep = (text) => { errors.push(String(text).slice(0, 300)); errors.splice(0, errors.length - 5); };
addEventListener('error', (e) => keep(e.message || e.error || '程式錯誤'));
addEventListener('unhandledrejection', (e) => keep(e.reason?.message ?? e.reason ?? 'Promise 錯誤'));

let h2c = null;
const loadH2C = () => h2c ?? (h2c = new Promise((ok, no) => {
  if (window.html2canvas) return ok(window.html2canvas);
  const s = document.createElement('script');
  s.src = '/vendor/html2canvas.min.js';
  s.onload = () => (window.html2canvas ? ok(window.html2canvas) : no(new Error('截圖工具載入失敗')));
  s.onerror = () => { h2c = null; no(new Error('截圖工具載入失敗')); };
  document.head.append(s);
}));

async function shoot() {
  const w = innerWidth, h = innerHeight;
  const canvas = await (await loadH2C())(document.body, {
    x: scrollX, y: scrollY, scrollX, scrollY, width: w, height: h,
    scale: Math.min(1.25, 1100 / Math.max(w, h, 1)), logging: false, imageTimeout: 2500,
    backgroundColor: getComputedStyle(document.documentElement).backgroundColor,
    ignoreElements: (el) => el.matches('video, #qr, #join-qr, [data-fb]'),
    // 截圖是在副本上重畫的，淡入動畫會從頭播放，字還沒出現就被截下來；副本裡把動畫都關掉（style.css 的 .fb-shooting）
    onclone: (doc) => doc.documentElement.classList.add('fb-shooting'),
  });
  for (const q of [0.78, 0.66, 0.55, 0.4, 0.26]) {
    const url = canvas.toDataURL('image/jpeg', q);
    if (url.length <= SHOT_MAX && url.startsWith('data:image/jpeg;base64,')) return url;
  }
  throw new Error('截圖太大');
}

const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A1.5 1.5 0 0 1 4 14.5z"/><path d="M12 6.5v4.5M12 13.4v.1"/></svg>';

/**
 * page：哪一頁（電腦、投放、教學）；log：回傳這一頁連線紀錄（字串陣列）的函式。
 * 回傳打開回報視窗的函式，給頁面上其他按鈕用。
 */
export function setupFeedback({ page, log = () => [] }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fb-btn';
  btn.dataset.fb = '';
  btn.title = '回報問題（會附上目前畫面）';
  btn.setAttribute('aria-label', '回報問題');
  btn.innerHTML = ICON;

  const box = document.createElement('dialog');
  box.className = 'fb-sheet';
  box.dataset.fb = '';
  box.setAttribute('aria-labelledby', 'fb-title');
  box.innerHTML = `
    <form method="dialog" class="fb-form">
      <div class="fb-head"><h2 id="fb-title">遇到什麼問題？</h2><button type="submit" class="fb-close" aria-label="關閉">✕</button></div>
      <div class="fb-preview"><img alt="目前畫面的截圖" hidden><p role="status"></p></div>
      <label for="fb-kind">問題類型</label>
      <select id="fb-kind" class="field">${KINDS.map((k) => `<option value="${k.id}">${k.label}</option>`).join('')}</select>
      <label for="fb-text">說明</label>
      <textarea id="fb-text" class="field" maxlength="1000" rows="4" placeholder="例如：按「開始投放」後畫面馬上停止、用的是 iPad 9"></textarea>
      <p class="note fb-what"></p>
      <p class="error fb-error" role="alert"></p>
      <button type="button" class="btn primary fb-send" disabled>送出回報</button>
    </form>
    <div class="fb-done" role="status" hidden><p>收到了，謝謝您 ^_^</p><p class="note">管理員會看到您在哪個畫面遇到問題。</p></div>`;
  document.body.append(btn, box);

  const q = (s) => box.querySelector(s);
  const img = q('img'), shotMsg = q('[role=status]'), text = q('#fb-text'), kind = q('#fb-kind');
  const send = q('.fb-send'), err = q('.fb-error');
  let shot = null; // { pending, image, promise }
  let busy = false;
  let timer = 0;

  const sync = () => {
    send.disabled = busy || !shot || !text.value.trim();
    send.textContent = busy ? '送出中…' : '送出回報';
    shotMsg.textContent = !shot ? '' : shot.pending ? '正在截圖…' : shot.image ? '已附上目前畫面' : '這次截圖失敗，還是可以送出說明。';
  };

  function open() {
    clearTimeout(timer);
    busy = false;
    text.value = '';
    kind.value = page === '投放' ? 'cast' : 'bug';
    err.textContent = '';
    img.hidden = true;
    img.removeAttribute('src');
    q('.fb-form').hidden = false;
    q('.fb-done').hidden = true;
    q('.fb-what').textContent = '會一起送出：目前畫面的截圖（學生投放的畫面不會截進去）、裝置與瀏覽器、這一頁的連線紀錄和錯誤訊息'
      + (page === '投放' ? '' : '，登入的話還有您的帳號') + '。只有管理員看得到。';
    const s = { pending: true, image: null };
    s.promise = shoot().catch((e) => { console.warn('[回報] 截圖失敗', e); return null; });
    s.promise.then((image) => {
      if (shot !== s) return;
      Object.assign(s, { pending: false, image });
      if (image) { img.src = image; img.hidden = false; }
      sync();
    });
    shot = s;
    // 等截圖開始抓了才打開視窗；視窗本身也有 data-fb，不會被截進去
    box.showModal();
    sync();
    text.focus();
  }

  async function submit() {
    const message = text.value.trim();
    if (!shot || !message || busy) return;
    busy = true;
    err.textContent = '';
    sync();
    const wait = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
    const image = shot.pending ? await wait(shot.promise, 4000) : shot.image;
    try {
      const res = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: kind.value, text: message.slice(0, 1000), shot: image ?? '',
          ctx: {
            page, path: location.pathname,
            viewport: `${innerWidth}x${innerHeight}@${Math.round((devicePixelRatio || 1) * 100) / 100}`,
            device: navigator.userAgent.slice(0, 200), touch: navigator.maxTouchPoints || 0,
            errors, log: log().slice(-40),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? '送不出去，請檢查網路後再按一次。');
      q('.fb-form').hidden = true;
      q('.fb-done').hidden = false;
      timer = setTimeout(() => box.close(), 2000);
    } catch (e) {
      err.textContent = e instanceof TypeError ? '送不出去，請檢查網路後再按一次。' : e.message;
    }
    busy = false;
    sync();
  }

  btn.addEventListener('click', open);
  text.addEventListener('input', sync);
  send.addEventListener('click', submit);
  box.addEventListener('click', (e) => { if (e.target === box && !busy) box.close(); }); // 點視窗外面關閉
  box.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
  box.addEventListener('close', () => { shot = null; btn.focus({ preventScroll: true }); });
  return open;
}
