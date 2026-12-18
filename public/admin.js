/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 管理頁：維護可以使用的 Email 名單和共用密碼（只有管理員能開）
import { $ } from './common.js';
import { KINDS } from './feedback.js';
import { backdrop, pointerGlow } from './fx.js';

backdrop();
pointerGlow();
let known = null; // 上一次畫出來的 Email，用來標出新加入的

async function api(method, body, path = '/api/members') {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.replace('/login');
    return new Promise(() => {}); // 正在換頁，不用再往下做
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? '沒有成功，請稍後再試。');
  return data;
}

function say(text, where = 'admin-message') {
  $(where).textContent = text;
}

function draw({ admin, members, passwordSetAt, teacherDomain }) {
  $('domain').hidden = !teacherDomain;
  $('domain').textContent = `@${teacherDomain} 的帳號可以直接登入，不用加入名單。`;
  $('count').textContent = `名單上有 ${members.length + 1} 人`;
  $('password-date').textContent = passwordSetAt
    ? `上次更換：${new Date(passwordSetAt).toLocaleDateString('zh-TW')}。`
    : '還沒有設定密碼，目前不能用密碼登入。';
  const rows = [
    row(admin, '管理員'),
    ...members.map((m) => row(m.email, `${new Date(m.addedAt).toLocaleDateString('zh-TW')} 加入`, true)),
  ];
  rows.forEach((li, i) => {
    const email = li.firstChild.textContent;
    if (!known) li.style.setProperty('--i', i);        // 第一次：依序浮上來
    else if (!known.has(email)) li.classList.add('fresh'); // 之後：新加入的亮一下
  });
  known = new Set(rows.map((li) => li.firstChild.textContent));
  $('members').replaceChildren(...rows);
}

function row(email, text, removable = false) {
  const li = document.createElement('li');
  const name = document.createElement('span');
  const note = document.createElement('span');
  name.textContent = email;
  note.textContent = text;
  note.className = 'note';
  li.append(name, note);
  if (removable) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = '移除';
    btn.setAttribute('aria-label', `移除 ${email}`);
    btn.onclick = () => run(btn, async () => {
      li.classList.add('leaving');
      const data = await api('DELETE', { email });
      draw(data);
      say(data.teacherDomain && email.endsWith(`@${data.teacherDomain}`)
        ? `已移除 ${email}。@${data.teacherDomain} 的帳號不在名單上也能登入。`
        : `已移除 ${email}，對方需要重新加入才能使用。`);
    });
    li.append(btn);
  }
  return li;
}

async function run(button, work, where) {
  button.disabled = true;
  try {
    await work();
  } catch (err) {
    say(err.message, where);
  }
  button.disabled = false;
}

$('add-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const emails = $('add-emails').value.split(/[\s,;，；、]+/).filter(Boolean);
  if (!emails.length) return say('請先輸入 Email。');
  run(e.submitter, async () => {
    draw(await api('POST', { emails }));
    $('add-emails').value = '';
    say(`已加入 ${emails.length} 個 Email。`);
  });
});

$('show-password').onchange = (e) => ($('new-password').type = e.target.checked ? 'text' : 'password');
$('password-form').addEventListener('submit', (e) => {
  e.preventDefault();
  run(e.submitter, async () => {
    draw(await api('POST', { password: $('new-password').value }, '/api/password'));
    $('new-password').value = '';
    say('密碼已更換。用舊密碼登入的人要重新登入。', 'password-message');
  }, 'password-message');
});

try {
  draw(await api('GET'));
  $('admin').hidden = false;
} catch {
  location.replace('/'); // 不是管理員
}

/* ---------- 問題回報 ---------- */

const KIND = Object.fromEntries(KINDS.map((k) => [k.id, k.label]));
let reports = [];
let filter = 'open';

function el(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
}
const when = (at) => new Date(at).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

function device(ua, touch) {
  const os = /iPad/.test(ua) || (/Macintosh/.test(ua) && touch > 1) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /CrOS/.test(ua) ? 'Chromebook'
    : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : '其他';
  const ver = ua.match(/Version\/([\d.]+)/)?.[1];
  const browser = /Line\//.test(ua) ? 'LINE' : /FBAN|FBAV/.test(ua) ? 'Facebook' : /Edg/.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? `Safari${ver ? ' ' + ver : ''}` : '其他瀏覽器';
  return `${os}・${browser}`;
}

function drawReports() {
  for (const b of document.querySelectorAll('[data-fbf]')) b.setAttribute('aria-pressed', String(b.dataset.fbf === filter));
  const open = reports.filter((r) => r.status === 'open').length;
  $('fb-jump').textContent = open ? `看問題回報（${open} 則待處理）` : '看問題回報';
  const list = reports.filter((r) => (filter === 'done' ? r.status === 'done' : r.status !== 'done'));
  if (!list.length) {
    $('fb-list').replaceChildren(el('li', { className: 'note', textContent: filter === 'done' ? '還沒有處理好的回報。' : '目前沒有待處理的回報 ^_^' }));
    return;
  }
  $('fb-list').replaceChildren(...list.map((r) => {
    const c = r.ctx ?? {};
    const meta = el('p', { className: 'fb-meta' },
      el('b', { textContent: KIND[r.kind] ?? '其他' }), el('span', { textContent: when(r.at) }),
      el('span', { textContent: r.who || (c.page === '投放' ? '投放的裝置（不用登入）' : '沒有登入') }),
      el('span', { textContent: `${c.page || '—'}頁` }), el('span', { textContent: device(c.device ?? '', c.touch ?? 0) }));
    const item = el('li', { className: 'fb-item' }, meta, el('p', { className: 'fb-msg', textContent: r.text }));
    // 截圖在伺服器檢查過只能是 JPEG 的 data URL
    if (/^data:image\/jpeg;base64,/.test(r.shot)) {
      const zoom = el('button', { type: 'button', className: 'fb-shot', ariaLabel: '放大或縮小截圖' }, el('img', { src: r.shot, alt: '回報時的畫面截圖' }));
      zoom.onclick = () => zoom.classList.toggle('big');
      item.append(zoom);
    } else item.append(el('p', { className: 'note', textContent: '（沒有截圖）' }));
    const ctx = el('dl', { className: 'fb-ctx' });
    const add = (k, v) => ctx.append(el('dt', { textContent: k }), v instanceof Node ? el('dd', {}, v) : el('dd', { textContent: v || '—' }));
    add('網址', c.path);
    add('畫面大小', c.viewport);
    add('瀏覽器', c.device);
    add('程式錯誤', c.errors?.length ? c.errors.join('\n') : '沒有');
    add('連線紀錄', c.log?.length ? el('ol', {}, ...c.log.map((t) => el('li', { textContent: t }))) : '沒有');
    item.append(el('details', {}, el('summary', { textContent: '網址、裝置與連線紀錄' }), ctx));
    const say = el('span', { className: 'note', role: 'status' });
    const act = (text, cls, fn) => { const b = el('button', { type: 'button', className: `btn ${cls}`, textContent: text }); b.onclick = () => fn(b); return b; };
    const save = async (b, method, body) => {
      b.disabled = true;
      say.textContent = '儲存中…';
      try {
        reports = await api(method, body, '/api/feedback');
        drawReports();
      } catch (err) {
        say.textContent = `沒有成功：${err.message}`;
        b.disabled = false;
      }
    };
    item.append(el('div', { className: 'fb-acts' },
      r.status === 'done'
        ? act('改回待處理', '', (b) => save(b, 'PATCH', { id: r.id, status: 'open' }))
        : act('處理好了', 'primary', (b) => save(b, 'PATCH', { id: r.id, status: 'done' })),
      // 刪除要按兩次：第一次只把按鈕改成「確定刪除？」
      act('刪除', 'quiet', (b) => {
        if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = '確定刪除？（刪了不能復原）'; return; }
        save(b, 'DELETE', { id: r.id });
      }),
      say));
    return item;
  }));
}

document.querySelector('.fb-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-fbf]');
  if (b) { filter = b.dataset.fbf; drawReports(); }
});

if (!$('admin').hidden) {
  try {
    reports = await api('GET', null, '/api/feedback');
    drawReports();
  } catch (err) {
    $('fb-list').replaceChildren(el('li', { className: 'note', textContent: `回報讀取失敗：${err.message}` }));
  }
}
