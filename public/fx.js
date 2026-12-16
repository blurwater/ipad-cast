/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 畫面特效：流動的背景、跟著游標的光點、按鈕水波、彩帶、圓形展開的換場。
// 全部只是裝飾：這個檔案載入失敗或被關掉，投放功能照常運作。

/** 使用者在系統設定「減少動態效果」時，所有會動的效果都停用 */
export const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

const NODE_COLORS = ['#2563eb', '#7c3aed', '#0891b2'];
const PARTY_COLORS = ['#2563eb', '#7c3aed', '#06b6d4', '#ec4899', '#f59e0b', '#10b981'];
const MAX_PIXELS = 3_700_000; // 畫布最多這麼多像素，4K 螢幕也不會拖慢舊電腦
const LINK = 150;             // 兩個光點多近會連線
const REACH = 230;            // 游標能拉到多遠的光點
const WAVE_MS = 900;          // 點一下的水波持續多久

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function makeCanvas(className) {
  const canvas = document.createElement('canvas');
  canvas.className = className;
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  const fit = () => {
    const w = innerWidth;
    const h = innerHeight;
    const scale = Math.min(devicePixelRatio || 1, 2, Math.sqrt(MAX_PIXELS / Math.max(1, w * h)));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    return { w, h };
  };
  return { canvas, ctx, fit };
}

/* ---------- 背景 ---------- */

let scene = null;

/**
 * 背景：慢慢流動的柔和色塊，加上一張光點網。
 * 游標靠近時光點會聚過來並連線，點一下會推開一圈水波。
 * 回傳 { pause(on) }：投放影片時暫停，省下電腦的力氣。
 */
export function backdrop() {
  if (scene) return scene;
  const aurora = document.createElement('div');
  aurora.className = 'aurora';
  aurora.setAttribute('aria-hidden', 'true');
  aurora.append(...Array.from({ length: 4 }, () => document.createElement('i')));
  const { canvas, ctx, fit } = makeCanvas('fx-net');
  document.body.prepend(aurora, canvas);
  requestAnimationFrame(() => aurora.classList.add('on'));

  const pointer = { x: 0, y: 0, on: false };
  const lean = { x: 0, y: 0, tx: 0, ty: 0 }; // 色塊跟著游標微微移動
  const waves = [];
  let nodes = [];
  let size = { w: 0, h: 0 };
  let paused = false;
  let frame = 0;
  let last = 0;
  let slow = 0;    // 連續有多少格畫得太慢
  let density = 1; // 光點的密度，電腦跑不動時會調低

  const newNode = () => ({
    x: Math.random() * size.w,
    y: Math.random() * size.h,
    dx: (Math.random() - 0.5) * 0.36, // 自己慢慢飄的速度
    dy: (Math.random() - 0.5) * 0.36,
    px: 0,                            // 被游標或水波推動的速度，會慢慢消失
    py: 0,
    r: 1.3 + Math.random() * 2.1,
    color: NODE_COLORS[Math.floor(Math.random() * NODE_COLORS.length)],
  });

  function resize() {
    size = fit();
    const count = Math.round(Math.min(110, (size.w * size.h) / 15000) * density);
    nodes = Array.from({ length: count }, (_, i) => nodes[i] ?? newNode());
    if (!frame) draw(performance.now());
  }

  function draw(now) {
    const { w, h } = size;
    const dt = clamp((now - last) / 16.7, 0.2, 3);
    last = now;
    ctx.clearRect(0, 0, w, h);

    for (let i = waves.length - 1; i >= 0; i--) {
      if (now - waves[i].at > WAVE_MS) waves.splice(i, 1);
    }

    for (const n of nodes) {
      if (pointer.on) {
        const dx = pointer.x - n.x;
        const dy = pointer.y - n.y;
        const d = Math.hypot(dx, dy);
        if (d < REACH && d > 24) {
          const pull = (1 - d / REACH) * 0.045 * dt;
          n.px += (dx / d) * pull;
          n.py += (dy / d) * pull;
        }
      }
      for (const wave of waves) {
        const dx = n.x - wave.x;
        const dy = n.y - wave.y;
        const d = Math.hypot(dx, dy) || 1;
        const front = 20 + (now - wave.at) * 0.55;
        if (Math.abs(d - front) < 46) {
          const push = (1 - (now - wave.at) / WAVE_MS) * 0.9 * dt;
          n.px += (dx / d) * push;
          n.py += (dy / d) * push;
        }
      }
      n.px *= 0.94 ** dt;
      n.py *= 0.94 ** dt;
      n.x += (n.dx + n.px) * dt;
      n.y += (n.dy + n.py) * dt;
      if (n.x < -20) n.x = w + 20;
      else if (n.x > w + 20) n.x = -20;
      if (n.y < -20) n.y = h + 20;
      else if (n.y > h + 20) n.y = -20;
    }

    ctx.lineWidth = 1;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        if (dx > LINK || dx < -LINK || dy > LINK || dy < -LINK) continue;
        const d = Math.hypot(dx, dy);
        if (d > LINK) continue;
        ctx.strokeStyle = `rgb(59 90 170 / ${((1 - d / LINK) * 0.2).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }

    if (pointer.on) {
      const glow = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, 170);
      glow.addColorStop(0, 'rgb(99 102 241 / .16)');
      glow.addColorStop(1, 'rgb(99 102 241 / 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(pointer.x - 170, pointer.y - 170, 340, 340);
      for (const n of nodes) {
        const d = Math.hypot(pointer.x - n.x, pointer.y - n.y);
        if (d > REACH) continue;
        ctx.strokeStyle = `rgb(109 40 217 / ${((1 - d / REACH) * 0.5).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(pointer.x, pointer.y);
        ctx.lineTo(n.x, n.y);
        ctx.stroke();
      }
    }

    ctx.globalAlpha = 0.6;
    for (const n of nodes) {
      ctx.fillStyle = n.color;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    for (const wave of waves) {
      const p = Math.max(0, (now - wave.at) / WAVE_MS); // 這一格的時間可能比點下去還早一點點
      ctx.strokeStyle = `rgb(37 99 235 / ${((1 - p) * 0.4).toFixed(3)})`;
      ctx.lineWidth = 0.5 + (1 - p) * 2.5;
      ctx.beginPath();
      ctx.arc(wave.x, wave.y, 20 + p * WAVE_MS * 0.55, 0, Math.PI * 2);
      ctx.stroke();
    }

    lean.x += (lean.tx - lean.x) * 0.05 * dt;
    lean.y += (lean.ty - lean.y) * 0.05 * dt;
    aurora.style.setProperty('--px', lean.x.toFixed(3));
    aurora.style.setProperty('--py', lean.y.toFixed(3));
  }

  function loop(now) {
    frame = 0;
    if (paused || document.hidden) return;
    slow = now - last > 30 ? slow + 1 : Math.max(0, slow - 2);
    if (slow > 45) lighten();
    draw(now);
    frame = requestAnimationFrame(loop);
  }
  // 電腦跑不動：先讓色塊停下來，還是慢就把光點減半
  function lighten() {
    slow = 0;
    if (aurora.classList.contains('lite')) {
      density = Math.max(0.25, density / 2);
      resize();
    }
    aurora.classList.add('lite');
  }
  function wake() {
    if (calm || frame || paused || document.hidden) return;
    last = performance.now();
    frame = requestAnimationFrame(loop);
  }

  addEventListener('resize', resize);
  document.addEventListener('visibilitychange', wake);
  if (!calm) {
    const follow = (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.on = true;
      lean.tx = e.clientX / innerWidth - 0.5;
      lean.ty = e.clientY / innerHeight - 0.5;
    };
    addEventListener('pointermove', follow, { passive: true });
    addEventListener('pointerdown', (e) => {
      follow(e);
      waves.push({ x: e.clientX, y: e.clientY, at: performance.now() });
      if (waves.length > 6) waves.shift();
    }, { passive: true });
    // 手指離開螢幕、游標移出視窗時，光點就放開
    addEventListener('pointerup', (e) => e.pointerType !== 'mouse' && (pointer.on = false), { passive: true });
    document.documentElement.addEventListener('pointerleave', () => (pointer.on = false));
  }
  resize();
  wake();

  scene = {
    pause(on) {
      paused = on;
      aurora.classList.toggle('still', on);
      wake();
    },
  };
  return scene;
}

/* ---------- 彩帶 ---------- */

let party = null;

/** 從 (x, y) 噴出彩帶，慶祝配對成功。會自己停下來，不佔資源 */
export function confetti(x, y, count = 90) {
  if (calm) return;
  party ??= makeParty();
  party.fire(x, y, count);
}

function makeParty() {
  const { canvas, ctx, fit } = makeCanvas('fx-top');
  document.body.append(canvas);
  let pieces = [];
  let size = fit();
  let frame = 0;
  let last = 0;
  addEventListener('resize', () => (size = fit()));

  function loop(now) {
    const dt = clamp((now - last) / 16.7, 0.2, 3);
    last = now;
    ctx.clearRect(0, 0, size.w, size.h);
    pieces = pieces.filter((p) => now - p.born < p.life && p.y < size.h + 40);
    for (const p of pieces) {
      p.vx *= 0.985 ** dt;
      p.vy = p.vy * 0.985 ** dt + 0.22 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.spin += p.turn * dt;
      const age = (now - p.born) / p.life;
      ctx.save();
      ctx.globalAlpha = age > 0.7 ? (1 - age) / 0.3 : 1;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.spin);
      ctx.scale(1, Math.cos(p.spin * 1.7)); // 像紙片一樣翻面
      ctx.fillStyle = p.color;
      if (p.round) {
        ctx.beginPath();
        ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      }
      ctx.restore();
    }
    frame = pieces.length ? requestAnimationFrame(loop) : 0;
    if (!frame) ctx.clearRect(0, 0, size.w, size.h);
  }

  return {
    fire(x, y, count) {
      const now = performance.now();
      for (let i = 0; i < count; i++) {
        const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.5; // 大多往上噴
        const speed = 5 + Math.random() * 11;
        pieces.push({
          x, y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          w: 7 + Math.random() * 7,
          h: 4 + Math.random() * 5,
          spin: Math.random() * 6,
          turn: (Math.random() - 0.5) * 0.4,
          round: Math.random() < 0.25,
          color: PARTY_COLORS[Math.floor(Math.random() * PARTY_COLORS.length)],
          born: now,
          life: 1500 + Math.random() * 1200,
        });
      }
      pieces = pieces.slice(-400);
      if (!frame) {
        last = now;
        frame = requestAnimationFrame(loop);
      }
    },
  };
}

/* ---------- 游標互動 ---------- */

/**
 * 按鈕和卡片會被游標「照亮」，按下按鈕有水波。
 * 只改外觀，不移動元素的位置，所以不會按不到。
 */
export function pointerGlow() {
  if (calm) return;
  addEventListener('pointermove', (e) => {
    const el = e.target.closest?.('.btn, .glow');
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top}px`);
  }, { passive: true });
  addEventListener('pointerdown', (e) => {
    const btn = e.target.closest?.('.btn:not(.quiet)');
    if (!btn || btn.disabled) return;
    const r = btn.getBoundingClientRect();
    const drop = document.createElement('span');
    drop.className = 'ripple';
    drop.style.setProperty('--x', `${e.clientX - r.left}px`);
    drop.style.setProperty('--y', `${e.clientY - r.top}px`);
    drop.style.setProperty('--s', String(Math.ceil(Math.max(r.width, r.height) / 5)));
    drop.addEventListener('animationend', () => drop.remove());
    btn.append(drop);
  }, { passive: true });
}

/** 卡片像浮在空中一樣，朝游標的方向微微傾斜，表面有反光。只在有滑鼠的裝置啟用 */
export function tilt(el, max = 7) {
  if (calm || !matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  let x = 0;
  let y = 0;
  let tx = 0;
  let ty = 0;
  let frame = 0;
  const step = () => {
    x += (tx - x) * 0.1;
    y += (ty - y) * 0.1;
    el.style.setProperty('--ry', (x * max).toFixed(2));
    el.style.setProperty('--rx', (-y * max).toFixed(2));
    el.style.setProperty('--gx', `${(50 + x * 45).toFixed(1)}%`);
    el.style.setProperty('--gy', `${(50 + y * 45).toFixed(1)}%`);
    el.style.setProperty('--glare', Math.min(1, Math.hypot(x, y) * 1.6).toFixed(2));
    frame = Math.abs(tx - x) + Math.abs(ty - y) > 0.002 ? requestAnimationFrame(step) : 0;
  };
  const aim = (nx, ny) => {
    tx = nx;
    ty = ny;
    frame ||= requestAnimationFrame(step);
  };
  addEventListener('pointermove', (e) => {
    const r = el.getBoundingClientRect();
    if (!r.width) return; // 卡片沒顯示
    aim(
      clamp((e.clientX - r.left - r.width / 2) / (innerWidth / 2), -1, 1),
      clamp((e.clientY - r.top - r.height / 2) / (innerHeight / 2), -1, 1),
    );
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => aim(0, 0));
}

/* ---------- 換場 ---------- */

/**
 * 切換大畫面時，用一個從 from 元素中心展開（或收合）的圓形轉場。
 * name 對應 style.css 的 html[data-swap="…"]。瀏覽器不支援時直接切換。
 */
export function swap(name, update, from) {
  if (calm || !document.startViewTransition || document.hidden) return update();
  const root = document.documentElement;
  const r = from?.getBoundingClientRect();
  const x = r?.width ? r.left + r.width / 2 : innerWidth / 2;
  const y = r?.width ? r.top + r.height / 2 : innerHeight / 2;
  // 圓剛好蓋住整個畫面的半徑：太大的話，動畫大半時間都在畫面外，看不到
  const reach = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty('--vx', `${x}px`);
  root.style.setProperty('--vy', `${y}px`);
  root.style.setProperty('--vr', `${Math.ceil(reach)}px`);
  root.dataset.swap = name;
  const transition = document.startViewTransition(update);
  // 轉場中途又換畫面時，前一個會被略過，這不是錯誤
  transition.ready.catch(() => {});
  transition.finished.catch(() => {}).then(() => {
    if (root.dataset.swap === name) delete root.dataset.swap;
  });
}
