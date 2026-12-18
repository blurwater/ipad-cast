/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 使用教學：卡片可以拖曳翻頁，也可以全部展開。這支程式沒載入時，五個步驟會直接全部列出來
import { $, isTouchApple } from './common.js';
import { setupFeedback } from './feedback.js';
import { backdrop, calm, confetti, pointerGlow, swap } from './fx.js';

setupFeedback({ page: '教學' });

const FLING = 0.45;     // 放手時的速度（像素／毫秒）超過這個就翻頁
const DISTANCE = 0.22;  // 或是拖超過卡片寬度的這個比例

backdrop();
pointerGlow();

const deck = $('deck');
const cards = [...deck.children];
let now = 0;
let furthest = 0;   // 看到第幾步了，之前的打勾
let stacked = true;

/* ---------- 步驟進度 ---------- */

const SVG = 'http://www.w3.org/2000/svg';
const draw = (tag, attrs) => {
  const el = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
};

const dots = cards.map((card, i) => {
  const li = document.createElement('li');
  const btn = document.createElement('button');
  const number = document.createElement('b');
  const icon = draw('svg', { viewBox: '0 0 44 44', 'aria-hidden': 'true' });
  icon.append(
    draw('circle', { cx: 22, cy: 22, r: 19 }),
    draw('circle', { cx: 22, cy: 22, r: 19, pathLength: 1, class: 'arc' }),
    draw('path', { d: 'M14 22.5l6 6 11-12', pathLength: 1, class: 'check' }),
  );
  number.textContent = i + 1;
  btn.type = 'button';
  btn.setAttribute('aria-label', `第 ${i + 1} 步：${card.querySelector('h2').lastChild.textContent}`);
  btn.append(icon, number);
  btn.onclick = () => go(i);
  li.append(btn);
  return li;
});
$('dots').append(...dots);

/* ---------- 翻頁 ---------- */

function go(i) {
  const next = Math.min(cards.length - 1, Math.max(0, i));
  const finished = next === cards.length - 1 && furthest < next;
  now = next;
  furthest = Math.max(furthest, now);
  render();
  if (finished) {
    // 第一次看到最後一步，放個彩帶
    const r = dots.at(-1).getBoundingClientRect();
    confetti(r.left + r.width / 2, r.top + r.height / 2, 70);
  }
}

function render() {
  deck.classList.toggle('stack', stacked);
  $('dots').hidden = $('nav').hidden = !stacked;
  cards.forEach((card, i) => {
    const pos = i - now;
    card.style.setProperty('--pos', Math.min(3, Math.max(0, pos)));
    card.classList.toggle('now', pos === 0);
    card.classList.toggle('past', pos < 0);
    card.classList.toggle('deep', pos > 2);
    card.classList.toggle('play', !stacked || pos === 0);
    card.inert = stacked && pos !== 0; // 被蓋住的卡片不能點，也不會被朗讀
  });
  dots.forEach((dot, i) => {
    dot.className = i === now ? 'now' : i < furthest || i < now ? 'done' : '';
    dot.classList.toggle('reached', i <= furthest);
    if (i === now) dot.firstChild.setAttribute('aria-current', 'step');
    else dot.firstChild.removeAttribute('aria-current');
  });
  $('where').textContent = `第 ${now + 1} 步，共 ${cards.length} 步`;
  $('prev').disabled = now === 0;
  $('next').disabled = now === cards.length - 1;
}

$('prev').onclick = () => go(now - 1);
$('next').onclick = () => go(now + 1);
document.addEventListener('keydown', (e) => {
  if (!stacked || e.target.matches('input')) return;
  if (e.key === 'ArrowRight') go(now + 1);
  if (e.key === 'ArrowLeft') go(now - 1);
});

/* ---------- 拖曳 ---------- */

let drag = null; // { id, x, y, dx, at, speed, moved }

deck.addEventListener('pointerdown', (e) => {
  if (!stacked || !e.isPrimary || e.button !== 0) return;
  drag = { id: e.pointerId, x: e.clientX, dx: 0, lastX: e.clientX, at: e.timeStamp, speed: 0, moved: false };
});
deck.addEventListener('pointermove', (e) => {
  if (e.pointerId !== drag?.id) return;
  const dx = e.clientX - drag.x;
  if (!drag.moved) {
    if (Math.abs(dx) < 8) return;
    drag.moved = true;
    deck.setPointerCapture(e.pointerId);
    deck.classList.add('drag');
    getSelection()?.removeAllRanges();
    hint?.remove();
  }
  const passed = e.timeStamp - drag.at;
  if (passed > 0) drag.speed = 0.6 * drag.speed + 0.4 * ((e.clientX - drag.lastX) / passed);
  drag.lastX = e.clientX;
  drag.at = e.timeStamp;
  // 前後沒有卡片的方向，拉起來要有阻力；往右是回上一步，只輕輕帶動
  const blocked = (dx < 0 && now === cards.length - 1) || (dx > 0 && now === 0);
  drag.dx = dx;
  cards[now].style.setProperty('--dx', (dx * (blocked ? 0.15 : dx > 0 ? 0.4 : 1)).toFixed(1));
  deck.style.setProperty('--pull', dx < 0 && !blocked ? Math.min(1, -dx / deck.clientWidth).toFixed(3) : 0);
});
const release = (e) => {
  if (e.pointerId !== drag?.id) return;
  const { dx, speed, moved } = drag;
  drag = null;
  if (!moved) return;
  deck.classList.remove('drag');
  const far = deck.clientWidth * DISTANCE;
  const step = e.type === 'pointercancel' ? 0 : dx < -far || speed < -FLING ? 1 : dx > far || speed > FLING ? -1 : 0;
  void deck.offsetWidth; // 先恢復動態效果，再改位置，卡片才會從放手的地方滑出去
  for (const card of cards) card.style.removeProperty('--dx');
  deck.style.removeProperty('--pull');
  if (step) go(now + step);
};
deck.addEventListener('pointerup', release);
deck.addEventListener('pointercancel', release);
deck.addEventListener('dragstart', (e) => e.preventDefault());

/* ---------- 顯示方式 ---------- */

cards.forEach((card, i) => card.style.setProperty('view-transition-name', `step-${i}`));

$('mode').addEventListener('change', (e) => {
  hint?.remove();
  swap('deck', () => {
    stacked = e.target.value === 'stack';
    render();
  });
});

/* ---------- 開始 ---------- */

let hint = null;
if (!calm) {
  hint = document.createElement('span');
  hint.className = 'swipe-hint';
  hint.setAttribute('aria-hidden', 'true');
  hint.addEventListener('animationend', () => hint.remove());
  cards[0].append(hint);
}
for (const type of ['click', 'keydown']) document.addEventListener(type, () => hint?.remove(), { once: true });

// 在 iPad 上看的人要投放，在電腦上看的人要接收，只留下用得到的按鈕
for (const link of document.querySelectorAll('.go a')) link.hidden = isTouchApple() !== (link.pathname === '/send');
if (isTouchApple()) {
  $('home').href = '/send';
  $('home').lastChild.textContent = '回投放頁';
}
for (const el of document.querySelectorAll('.site')) el.textContent = location.host;

$('mode').hidden = false;
render();
