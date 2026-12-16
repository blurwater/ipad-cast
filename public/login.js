/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 登入頁：用 Google 帳號或管理員給的密碼登入，換成本站的登入狀態
import { $ } from './common.js';
import { FIREBASE } from './firebase-config.js';
import { backdrop, pointerGlow } from './fx.js';

backdrop();
pointerGlow();

const SDK = 'https://www.gstatic.com/firebasejs/12.19.0';

const ERRORS = {
  'auth/popup-blocked': '瀏覽器擋住了登入視窗，請允許彈出視窗後再按一次。',
  'auth/network-request-failed': '網路不通，請確認可以上網後再試。',
  'auth/unauthorized-domain': '這個網址還沒加入 Google 登入的允許清單，請通知管理員。',
};

function fail(text) {
  $('login-message').textContent = text;
}

/** 登入成功就換到首頁並回傳 true，失敗會顯示原因 */
async function signIn(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) {
    location.replace('/');
    return true;
  }
  fail((await res.json().catch(() => ({}))).error ?? '登入失敗，請稍後再試。');
  return false;
}

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  fail('');
  const password = $('password').value.trim();
  if (!password) return fail('請先輸入密碼。');
  e.submitter.disabled = true;
  const ok = await signIn('/api/login-password', { password }).catch(() => fail('網路不通，請確認可以上網後再試。'));
  if (ok) return;
  e.submitter.disabled = false;
  $('password').select();
});

let sdk;
let auth;

async function prepare() {
  try {
    // 先載入好，按下按鈕才能馬上開視窗，不會被當成廣告擋掉
    const [{ initializeApp }, authSdk] = await Promise.all([
      import(`${SDK}/firebase-app.js`),
      import(`${SDK}/firebase-auth.js`),
    ]);
    sdk = authSdk;
    // 只放在記憶體，不把 Google 登入留在教室的公用電腦
    auth = sdk.initializeAuth(initializeApp(FIREBASE), {
      persistence: sdk.inMemoryPersistence,
      popupRedirectResolver: sdk.browserPopupRedirectResolver,
    });
    $('login').disabled = false;
  } catch {
    fail('載入不了 Google 登入，請確認網路後重新整理。');
  }
}

$('login').onclick = async () => {
  fail('');
  $('login').disabled = true;
  try {
    const provider = new sdk.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const { user } = await sdk.signInWithPopup(auth, provider);
    const idToken = await user.getIdToken();
    await sdk.signOut(auth);
    if (await signIn('/api/login', { idToken })) return;
  } catch (err) {
    const cancelled = err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request';
    if (!cancelled) fail(ERRORS[err.code] ?? `登入失敗（${err.code ?? err.message}）。`);
  }
  $('login').disabled = false;
};

prepare();

// 試用只有一次，用過就不再顯示按鈕。查不到也沒關係，按下去伺服器還會再檢查
fetch('/api/guest').then((res) => res.json()).then(({ used }) => {
  $('try').hidden = used;
  $('used').hidden = !used;
}).catch(() => {});
