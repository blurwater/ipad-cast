/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 管理頁：維護可以使用的 Email 名單和共用密碼（只有管理員能開）
import { $ } from './common.js';
import { backdrop, pointerGlow } from './fx.js';

backdrop();
pointerGlow();
let known = null; // 上一次畫出來的 Email，用來標出新加入的

async function api(method, body, path = '/api/members') {
  const res = await fetch(path, {
    method,
    headers: body && { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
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
