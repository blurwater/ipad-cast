/*
Required Notice: Copyright (c) 2026 瓦特老師 (https://github.com/blurwater/ipad-cast)
授權：PolyForm Noncommercial 1.0.0，限非商業使用 https://polyformproject.org/licenses/noncommercial/1.0.0
*/
// 問題回報：任何人都能從網頁右側的按鈕送出（電腦、iPad、教學頁），只有管理員看得到。
// 附上目前畫面的截圖、網址、裝置、最近的錯誤，這裡另外附連線紀錄。
// 資料存在 Members（整個網站只有一份），在「名單與密碼」頁看。
import { WorkerEntrypoint } from 'cloudflare:workers';
import { currentUser, guesser, json, members, readJson } from './auth.js';

const KINDS = ['bug', 'cast', 'confused', 'idea'];  // 名稱在 public/feedback.js 的 KINDS
const TEXT_MAX = 1000;
const SHOT_MAX = 300_000;                            // 截圖 data URL 的字數上限，網頁會先壓到 22 萬字以內
const SHOT = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
const PAGES = ['電腦', '投放', '教學'];

// 網頁送來的其他資料只收這些欄位，每一欄都裁好長度，不存原樣
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const lines = (v, count, max) => (Array.isArray(v) ? v.slice(-count).map((x) => str(x, max)).filter(Boolean) : []);
function cleanContext(c) {
  c = c && typeof c === 'object' ? c : {};
  return {
    page: PAGES.includes(c.page) ? c.page : '',
    path: str(c.path, 40).replace(/[?#].*/, ''), // 投放頁的網址帶著加入用的鑰匙，只留路徑
    viewport: str(c.viewport, 40),
    device: str(c.device, 200),
    touch: Math.min(Math.max(Number(c.touch) || 0, 0), 20),
    errors: lines(c.errors, 5, 300),
    log: lines(c.log, 40, 200),
  };
}

/** 不是回報的網址就回傳 undefined。來源（Origin）由呼叫端先檢查過 */
export async function handleFeedback(request, env, path) {
  if (path !== '/api/feedback') return;

  if (request.method === 'POST') {
    const body = await readJson(request, SHOT_MAX + 30_000);
    const text = str(body.text, TEXT_MAX + 1).trim();
    const shot = typeof body.shot === 'string' ? body.shot : '';
    if (!KINDS.includes(body.kind) || !text || text.length > TEXT_MAX) return json({ error: '請寫下遇到什麼問題（1000 字以內）。' }, 400);
    if (shot && (shot.length > SHOT_MAX || !SHOT.test(shot))) return json({ error: '截圖格式不對。' }, 400);
    const user = await currentUser(request, env);
    const who = user?.email ?? ''; // 只採用伺服器確認過的登入身分，不收網頁自己填的
    const result = await members(env).addFeedback({ kind: body.kind, text, shot, ctx: cleanContext(body.ctx), who }, guesser(request));
    if (result === 'busy') return json({ error: '回報太多了，請過一陣子再送。' }, 429);
    return json({ ok: true });
  }

  const user = await currentUser(request, env);
  if (!user) return json({ error: '請先登入' }, 401);
  if (!user.admin) return json({ error: '只有管理員可以看回報' }, 403);
  if (request.method === 'GET') return json(await members(env).feedbackList());
  if (request.method === 'PATCH' || request.method === 'DELETE') {
    const { id, status } = await readJson(request);
    const next = request.method === 'DELETE' ? 'gone' : status;
    if (!Number.isSafeInteger(id) || !['open', 'done', 'gone'].includes(next)) return json({ error: '資料不對' }, 400);
    return json(await members(env).setFeedback(id, next));
  }
}

/**
 * 給另一支寄通知信的 Worker（例如每 5 分鐘寄一次 Gmail）讀新回報。沒有設定服務繫結就用不到。
 * 這是 Cloudflare 的服務繫結入口，只有同一個帳號裡設定了繫結的程式叫得到，網路上沒有網址可以連。
 * 只回傳通知信要用的文字欄位：不含截圖（只說有沒有附）、IP、連線紀錄。
 */
export class NotifyFeed extends WorkerEntrypoint {
  async feedbackSince(since, limit = 30) {
    const at = Date.parse(since);
    if (!Number.isFinite(at)) throw new Error('時間格式不對');
    const rows = await members(this.env).feedbackSince(at, Math.min(Math.max(Number(limit) || 30, 1), 50));
    return rows.map(({ at, kind, text, ctx, who, shot }) => ({
      at: new Date(at).toISOString(), kind, text, who, shot,
      page: ctx.page, path: ctx.path, device: ctx.device, touch: ctx.touch, errors: ctx.errors,
    }));
  }
}
