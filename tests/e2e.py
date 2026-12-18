"""iPad 無線投放：端對端測試

先開本機伺服器（登入改用測試自己產生的金鑰驗證）：
  npx.cmd --yes wrangler@4 dev --port 8799 --var GOOGLE_JWKS_URL:http://127.0.0.1:8798/jwks --var ADMIN_EMAIL:admin@example.com --var FIREBASE_PROJECT_ID:test-project --var TEACHER_DOMAIN:teachers.example.com
再執行：
  python tests/e2e.py [截圖資料夾]

只檢查正式站（不登入，只測訪客看得到的部分）：先設定環境變數 CAST_BASE=https://cast.example.com

用兩個瀏覽器分別扮演電腦和 iPad，走真正的 WebRTC 連線。
螢幕畫面用會動的純色畫布代替，從電腦端收到的顏色確認畫面真的有送到。
iPad 的系統螢幕分享視窗、切換 App 後的行為，這裡測不到，要用實機驗證。
"""
import io
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from PIL import Image
from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("CAST_BASE", "http://localhost:8799")
SHOTS = Path(sys.argv[1]) if len(sys.argv) > 1 else None

# 用畫布代替螢幕；window.fakeScreen.track 可以模擬系統停止或暫停分享
FAKE_SCREEN = """
(color, scale = 1) => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas');
    c.width = 2360 * scale; c.height = 1640 * scale;
    const g = c.getContext('2d');
    g.scale(scale, scale);
    let n = 0;
    const draw = () => {
      g.fillStyle = color; g.fillRect(0, 0, 2360, 1640);
      g.fillStyle = '#fff'; g.font = '200px sans-serif'; g.fillText('iPad ' + n++, 200, 400);
    };
    draw(); setInterval(draw, 50);
    const stream = c.captureStream(30);
    window.fakeScreen = { track: stream.getVideoTracks()[0], canvas: c };
    return stream;
  };
}
"""

# 收到的影片右下角的顏色。label 是幾號那一格，沒給就是畫面上第一格
PIXEL = """
(label) => {
  const v = document.querySelector(label ? `.tile[data-label="${label}"] video` : '.tile:not([hidden]) video');
  if (!v?.srcObject || !v.videoWidth) return null;
  const c = document.createElement('canvas'); c.width = 1; c.height = 1;
  const g = c.getContext('2d');
  g.drawImage(v, v.videoWidth - 60, v.videoHeight - 60, 20, 20, 0, 0, 1, 1);
  return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3);
}
"""


ADMIN = "admin@example.com"  # 假的管理員，測試伺服器要用 --var ADMIN_EMAIL 換成這個
TEACHER = "teacher@example.com"
SCHOOL_TEACHER = "test-teacher@teachers.example.com"  # 假的帳號，網域要和測試伺服器的 --var TEACHER_DOMAIN 相同
PROJECT = "test-project"  # 要和測試伺服器的 --var FIREBASE_PROJECT_ID 相同

# 在瀏覽器裡產生兩把金鑰：good 的公鑰會公布給伺服器，bad 用來假造憑證
MAKE_KEYS = """
async () => {
  const algo = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  window.signers = {};
  for (const name of ['good', 'bad']) window.signers[name] = await crypto.subtle.generateKey(algo, true, ['sign', 'verify']);
  return crypto.subtle.exportKey('jwk', window.signers.good.publicKey);
}
"""
SIGN = """
async ({ header, claims, key }) => {
  const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const part = (data) => b64(new TextEncoder().encode(JSON.stringify(data)));
  const body = part(header) + '.' + part(claims);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', window.signers[key].privateKey, new TextEncoder().encode(body));
  return body + '.' + b64(new Uint8Array(sig));
}
"""
CALL = """
async ({ method, path, body }) => {
  const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body === null ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}
"""


class FakeGoogle:
    """代替 Google：公布公鑰、簽發登入憑證"""

    def __init__(self, browser):
        self.page = browser.new_page()
        self.page.goto(BASE + "/send")
        self.kid = f"test-{time.time_ns()}"
        jwk = self.page.evaluate(MAKE_KEYS)
        body = json.dumps({"keys": [{**jwk, "kid": self.kid, "alg": "RS256", "use": "sig"}]}).encode()

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 8798), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def token(self, email, key="good", header=None, **changes):
        now = int(time.time())
        claims = {
            "iss": f"https://securetoken.google.com/{PROJECT}", "aud": PROJECT, "sub": "uid-" + email,
            "iat": now, "auth_time": now, "exp": now + 3600, "email": email, "email_verified": True,
            "firebase": {"sign_in_provider": "google.com"}, **changes,
        }
        return self.page.evaluate(SIGN, {"header": header or {"alg": "RS256", "kid": self.kid}, "claims": claims, "key": key})


def call(page, method, path, body=None):
    return page.evaluate(CALL, {"method": method, "path": path, "body": body})


def logout_from(origin):
    """不經過瀏覽器，自稱從 origin 這個網站送出登出要求，回傳狀態碼。origin 是 None 就不帶來源"""
    headers = {"Content-Type": "application/json", "User-Agent": "Mozilla/5.0 e2e"}
    if origin:
        headers["Origin"] = origin
    try:
        return urllib.request.urlopen(urllib.request.Request(BASE + "/api/logout", b"{}", headers), timeout=20).status
    except urllib.error.HTTPError as err:
        return err.code


class Bench:
    def __init__(self, browser, google=None):
        self.browser = browser
        self.google = google
        self.errors = []
        self.ignore = None  # 這項測試預期會看到的 HTTP 錯誤，例如 "401"
        self.contexts = []

    def page(self, name, **opts):
        ctx = self.browser.new_context(locale="zh-TW", **opts)
        self.contexts.append(ctx)
        page = ctx.new_page()
        page.on("pageerror", lambda e: self.errors.append(f"{name}: {e}"))
        page.on("console", lambda m: m.type == "error" and not self.expected(m.text) and self.errors.append(f"{name}: {m.text}"))
        return page

    def expected(self, text):
        return self.ignore is not None and f"status of {self.ignore}" in text

    def signed_in(self, email=ADMIN):
        page = self.page("電腦", viewport={"width": 1440, "height": 810})
        page.goto(BASE + "/send")
        got = call(page, "POST", "/api/login", {"idToken": self.google.token(email)})
        assert got["status"] == 200, got
        return page

    def host(self, email=ADMIN):
        page = self.signed_in(email)
        page.goto(BASE + "/")
        expect(page.locator("#status-text")).to_have_text("等待裝置連線")
        return page

    def ipad(self, url="/send", color="rgb(200,30,30)", scale=1):
        """scale：同時開很多組時把畫面縮小，不然瀏覽器編碼不過來，每一步都會慢好幾秒"""
        page = self.page("iPad", viewport={"width": 820, "height": 1180})
        page.add_init_script(f"({FAKE_SCREEN})('{color}', {scale})")
        # 留下建立的連線，測試可以看送出的畫質
        page.add_init_script("window.pcs = []; const P = RTCPeerConnection; window.RTCPeerConnection = class extends P { constructor(...a) { super(...a); pcs.push(this); } };")
        page.goto(BASE + url)
        return page

    def close(self):
        for ctx in self.contexts:
            ctx.close()


def code_of(host):
    return re.sub(r"\D", "", host.locator("#code").inner_text())


def link_of(host):
    ident = host.evaluate("JSON.parse(sessionStorage.getItem('host'))")
    return f"/send#{ident['code']}.{ident['key']}"


def view(ipad, name):
    expect(ipad.locator(f'[data-view="{name}"]')).to_be_visible(timeout=12000)


def wait_color(host, want, timeout=15000, label=None):
    host.wait_for_function(
        f"([want, label]) => {{ const p = ({PIXEL})(label); return p && p.every((v, i) => Math.abs(v - want[i]) < 30); }}",
        arg=[want, label], timeout=timeout,
    )


VIDEO = "document.querySelector('.tile video')"



def start_by_qr(b, host, color="rgb(200,30,30)"):
    ipad = b.ipad(link_of(host), color)
    view(ipad, "ready")
    ipad.click("#start")
    return ipad


def shot(page, name):
    if SHOTS:
        page.screenshot(path=str(SHOTS / f"{name}.png"))


# ---------------------------------------------------------------- 測試項目

def 掃碼投放_結束(b):
    host = b.host()
    shot(host, "1-電腦等待")
    ipad = b.ipad(link_of(host))
    view(ipad, "ready")
    assert "#" not in ipad.url, "通行碼應該從網址列移除"
    shot(ipad, "2-iPad已配對")
    ipad.click("#start")
    expect(ipad.locator("#cast-status")).to_have_text("正在投放", timeout=15000)
    wait_color(host, [200, 30, 30])
    expect(host.locator(".tile .overlay")).to_be_hidden()
    host.mouse.move(300, 300)
    host.click("#info-toggle")
    host.wait_for_timeout(4500)
    size = host.evaluate(f"[{VIDEO}.videoWidth, {VIDEO}.videoHeight]")
    expect(host.locator("#log")).to_contain_text("畫面編碼：")
    assert max(size) <= 1920, f"長邊應縮到 1920 以內，實際 {size}"
    shot(host, "3-電腦投放中")
    shot(ipad, "4-iPad投放中")
    ipad.click("#stop")
    view(ipad, "ready")
    expect(host.locator("#lobby")).to_be_visible()
    # 停止後可以直接再投一次
    ipad.click("#start")
    wait_color(host, [200, 30, 30])
    # 換電腦端結束
    host.mouse.move(400, 400)
    host.click("#stop")
    expect(ipad.locator("#ready-message")).to_have_text("電腦端結束了投放。")
    assert ipad.evaluate("fakeScreen.track.readyState") == "ended", "電腦端結束後，iPad 應停止擷取"


def 配對標記_iPad離開就消失(b):
    host = b.host()
    expect(host.locator("#paired")).to_be_hidden()
    assert host.get_attribute("#lobby", "data-step") == "1"
    ipad = b.ipad(link_of(host))
    view(ipad, "ready")
    expect(host.locator("#paired")).to_be_visible()
    expect(host.locator("#status-text")).to_contain_text("裝置已配對")
    assert host.get_attribute("#lobby", "data-step") == "2"
    shot(host, "11-電腦已配對")
    # 電腦重新整理後，仍然知道 iPad 還連著
    host.reload()
    expect(host.locator("#paired")).to_be_visible()
    ipad.click('[data-view="ready"] [data-leave]')
    expect(host.locator("#paired")).to_be_hidden()
    expect(host.locator("#status-text")).to_have_text("等待裝置連線")


def 輸入代碼_允許(b):
    host = b.host()
    ipad = b.ipad()
    view(ipad, "code")
    shot(ipad, "5-iPad輸入代碼")
    ipad.fill("#code-input", code_of(host))
    expect(ipad.locator("#cells .filled")).to_have_count(6)  # 六個格子都填上數字
    ipad.click("#code-form button")
    expect(ipad.locator("#busy-title")).to_have_text("等待電腦允許")
    expect(host.locator("#ask")).to_be_visible()
    check = ipad.inner_text("#busy-check")
    assert re.fullmatch(r"[1-9]\d", check), check
    expect(host.locator("#ask-title")).to_have_text(f"{check} 號裝置想連線")
    shot(host, "6-電腦詢問")
    shot(ipad, "6b-iPad核對號碼")
    host.click("#ask-yes")
    view(ipad, "ready")
    ipad.click("#start")
    wait_color(host, [200, 30, 30])


CHROMEBOOK = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"


def Chromebook_輸入代碼投放(b):
    host = b.host()
    expect(host.locator("#site-send")).to_contain_text("/send")
    book = b.page("Chromebook", viewport={"width": 1366, "height": 768}, user_agent=CHROMEBOOK)
    book.add_init_script(f"({FAKE_SCREEN})('rgb(200,30,30)')")
    # 記下網頁要求擷取什麼，並假裝使用者選了 window.surface
    book.add_init_script("""
      const capture = navigator.mediaDevices.getDisplayMedia;
      navigator.mediaDevices.getDisplayMedia = async (options) => {
        window.asked = options;
        const s = await capture();
        const [t] = s.getVideoTracks();
        const settings = t.getSettings.bind(t);
        t.getSettings = () => ({ ...settings(), displaySurface: window.surface ?? 'monitor' });
        return s;
      };
    """)
    book.goto(BASE + "/send")
    view(book, "code")
    expect(book.locator("#code-intro")).to_contain_text("Chromebook 不用登入")
    shot(book, "50-Chromebook輸入代碼")
    book.fill("#code-input", code_of(host))
    book.click("#code-form button")
    host.click("#ask-yes")
    view(book, "ready")
    expect(book.locator("#ready-note")).to_contain_text("整個螢幕")
    shot(book, "51-Chromebook已配對")
    book.click("#start")
    expect(book.locator("#cast-status")).to_have_text("正在投放", timeout=15000)
    expect(book.locator("#cast-text")).to_contain_text("可以切換到其他 App")
    assert book.evaluate("asked.video.displaySurface") == "monitor", "應該先停在整個螢幕"
    wait_color(host, [200, 30, 30])
    book.click("#stop")
    view(book, "ready")
    # 只分享分頁時要提醒
    book.evaluate("window.surface = 'browser'")
    book.click("#start")
    expect(book.locator("#cast-text")).to_contain_text("只分享這個分頁", timeout=15000)
    wait_color(host, [200, 30, 30])
    shot(book, "52-Chromebook只分享分頁")


def 輸入代碼_拒絕與錯誤代碼(b):
    host = b.host()
    ipad = b.ipad()
    ipad.fill("#code-input", "12")
    ipad.click("#code-form button")
    expect(ipad.locator("#code-error")).to_contain_text("6 個數字")
    ipad.fill("#code-input", str((int(code_of(host)) + 1) % 1000000).zfill(6))
    ipad.click("#code-form button")
    expect(ipad.locator("#code-error")).to_contain_text("找不到這個代碼")
    ipad.fill("#code-input", code_of(host))
    ipad.click("#code-form button")
    host.click("#ask-no")
    expect(ipad.locator("#code-error")).to_contain_text("沒有允許")


def 等待中取消_詢問視窗會關閉(b):
    host = b.host()
    ipad = b.ipad()
    ipad.fill("#code-input", code_of(host))
    ipad.click("#code-form button")
    expect(host.locator("#ask")).to_be_visible()
    ipad.click('[data-view="busy"] [data-leave]')
    expect(host.locator("#ask")).to_be_hidden()


def 更換代碼_舊連結失效(b):
    host = b.host()
    old_link, old_code = link_of(host), code_of(host)
    host.click("#new-code")
    expect(host.locator("#status-text")).to_have_text("等待裝置連線")
    assert code_of(host) != old_code
    ipad = b.ipad(old_link)
    expect(ipad.locator("#code-error")).to_contain_text("找不到這個代碼")


def 電腦重新整理_自動恢復(b):
    host = b.host()
    start_by_qr(b, host)
    wait_color(host, [200, 30, 30])
    code = code_of(host)
    host.reload()
    wait_color(host, [200, 30, 30])
    assert code_of(host) == code, "重新整理後代碼不應改變"


def 配對伺服器斷線_畫面不中斷(b):
    host = b.host()
    # 攔下 WebSocket，之後可以從外面切斷
    ipad = b.page("iPad", viewport={"width": 820, "height": 1180})
    ipad.add_init_script(f"({FAKE_SCREEN})('rgb(200,30,30)')")
    ipad.add_init_script(
        "window.socks = []; const W = WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); socks.push(this); } };"
    )
    ipad.goto(BASE + link_of(host))
    view(ipad, "ready")
    ipad.click("#start")
    wait_color(host, [200, 30, 30])
    ipad.evaluate("socks.at(-1).close()")
    ipad.wait_for_function("() => socks.length >= 2 && socks.at(-1).readyState === 1")
    host.wait_for_timeout(1500)
    wait_color(host, [200, 30, 30])
    expect(host.locator(".tile .overlay")).to_be_hidden()
    expect(ipad.locator("#cast-status")).to_have_text("正在投放")
    # 重連後，電腦端的「結束投放」仍然有效
    host.mouse.move(200, 200)
    host.click("#stop")
    view(ipad, "ready")


def 系統停止與暫停分享(b):
    host = b.host()
    ipad = start_by_qr(b, host)
    wait_color(host, [200, 30, 30])
    ipad.evaluate("fakeScreen.track.dispatchEvent(new Event('mute'))")
    expect(host.locator(".tile .overlay-title")).to_have_text("畫面暫停")
    ipad.evaluate("fakeScreen.track.dispatchEvent(new Event('unmute'))")
    expect(host.locator(".tile .overlay")).to_be_hidden()
    ipad.evaluate("fakeScreen.track.dispatchEvent(new Event('ended'))")
    view(ipad, "ready")
    expect(host.locator("#lobby")).to_be_visible()
    expect(host.locator("#log")).to_contain_text("停止投放：系統停止了螢幕分享")


# 假的 iPad：pad.angle 是從直放往左轉了幾度。真的 iPad 以橫放為 0 度，所以 screen.orientation.angle 和它不一樣。follow 為 false 時，擷取的畫面固定是直的，轉向後內容會側躺（實機測到的情況）
FAKE_PAD = """
(pad) => {
  window.pad = pad;
  const type = { 0: 'portrait-primary', 90: 'landscape-primary', 180: 'portrait-secondary', 270: 'landscape-secondary' };
  Object.defineProperty(ScreenOrientation.prototype, 'angle', { get: () => (450 - pad.angle) % 360 });
  Object.defineProperty(ScreenOrientation.prototype, 'type', { get: () => type[pad.angle] });
  Object.defineProperty(Document.prototype, 'hidden', { get: () => !!pad.hidden });
  Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
  Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas');
    const g = c.getContext('2d');
    const draw = () => {
      const [w, h] = pad.angle % 180 ? [1180, 820] : [820, 1180];
      const size = pad.follow ? [w, h] : [820, 1180];
      if (c.width !== size[0] || c.height !== size[1]) [c.width, c.height] = size;
      g.resetTransform();
      g.translate(c.width / 2, c.height / 2);
      if (!pad.follow) g.rotate(pad.angle * Math.PI / 180);
      g.translate(-w / 2, -h / 2);
      g.fillStyle = 'rgb(200,30,30)'; g.fillRect(0, 0, w, h);
      g.fillStyle = 'rgb(20,60,200)'; g.fillRect(0, 0, w * .4, h * .4);  // 藍色在使用者看到的左上角
      g.fillStyle = '#fff'; g.font = '90px sans-serif'; g.fillText('iPad ' + Date.now() % 100, w * .45, h * .6);
    };
    draw(); setInterval(draw, 50);
    return c.captureStream(30);
  };
}
"""


def upright(host, landscape, name=None):
    """電腦上看到的畫面是正的：方向對、剛好放滿，藍色在左上角。
    要隔 1.5 秒連續兩次都對：iPad 剛轉向時，螢幕上還留著上一張畫面，只看一次會把舊畫面當成轉好了"""
    w, h = (810 * 1180 / 820, 810) if landscape else (810 * 820 / 1180, 810)
    left = (1440 - w) / 2
    # 「側邊」在橫的畫面裡面、直的畫面外面，用來分辨畫面是橫的還是直的
    spots = {"左上": (left + w * .1, h * .1), "右上": (left + w * .9, h * .1), "左下": (left + w * .1, h * .85), "側邊": (160, 405)}
    want = {"左上": "藍", "右上": "紅", "左下": "紅", "側邊": "紅" if landscape else "黑"}
    good = 0
    for _ in range(60):
        img = Image.open(io.BytesIO(host.screenshot())).convert("RGB")
        seen = {k: "藍" if (c := img.getpixel((int(x), int(y))))[2] > 150 else "紅" if c[0] > 150 else "黑" for k, (x, y) in spots.items()}
        good = good + 1 if seen == want else 0
        if good == 2:
            break
        host.wait_for_timeout(1500 if good else 200)
    if name:
        shot(host, name)
    assert good == 2, seen


def 轉向_自動轉正(b):
    host = b.host()
    ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"
    ipad = b.page("iPad", viewport={"width": 820, "height": 1180}, user_agent=ua)
    ipad.add_init_script(f"({FAKE_PAD})({{ angle: 0, follow: false }})")
    ipad.goto(BASE + link_of(host))
    view(ipad, "ready")
    ipad.click("#start")
    upright(host, False)
    rotate = "(angle) => { pad.angle = angle; screen.orientation.dispatchEvent(new Event('change')); }"
    for angle in (90, 270, 180, 0, 90):
        ipad.evaluate(rotate, angle)
        upright(host, angle % 180 == 90, f"43-自動轉正{angle}")
    expect(host.locator("#log")).to_contain_text("iPad 是橫向（landscape-primary）")
    expect(host.locator("#log")).to_contain_text("自動旋轉畫面")

    # 切到別的 App：沒有通知，但網頁還在執行時查得到；只閃一下的不算
    ipad.evaluate("() => { pad.hidden = true; pad.angle = 0; }")
    upright(host, False)
    expect(host.locator("#log")).to_contain_text("（在背景查到）")
    # 老師自己按的不會被蓋掉，直到 iPad 又轉向
    host.mouse.move(300, 300)
    host.click("#rotate")
    host.wait_for_timeout(5000)
    assert host.evaluate(f"{VIDEO}.classList.contains('sideways')"), "手動旋轉被自動蓋掉了\n" + host.locator("#log").inner_text()
    ipad.evaluate("() => { pad.hidden = false; pad.angle = 90; document.dispatchEvent(new Event('visibilitychange')); }")
    upright(host, True)

    # 電腦重新整理後，仍然知道要轉
    host.reload()
    upright(host, True)
    # 橫著拿的時候重新開始投放
    ipad.click("#stop")
    view(ipad, "ready")
    ipad.click("#start")
    upright(host, True)

    # 日後 Safari 改成畫面會跟著轉：不可以再多轉一次
    ipad.evaluate("pad.follow = true")
    upright(host, True)
    for angle in (0, 90, 0):
        ipad.evaluate(rotate, angle)
        host.wait_for_timeout(1500)
        upright(host, angle == 90)
        assert not host.evaluate(f"{VIDEO}.classList.contains('sideways')")


def 轉向_手動旋轉(b):
    host = b.host()
    ipad = start_by_qr(b, host)
    wait_color(host, [200, 30, 30])
    box = f"() => {{ const video = {VIDEO}; const r = video.getBoundingClientRect(); return [video.clientWidth, video.clientHeight, r.left, r.top, r.width, r.height].map(Math.round); }}"
    flat = [1440, 810, 0, 0, 1440, 810]
    assert host.evaluate(box) == flat, host.evaluate(box)
    # iPad 送來的畫面沒有轉：老師按按鈕，轉完仍然剛好放滿，四次回到原位
    for want in ([810, 1440, 0, 0, 1440, 810], flat, [810, 1440, 0, 0, 1440, 810], flat):
        host.mouse.move(300, 300)
        host.click("#rotate")
        host.wait_for_timeout(500)
        assert host.evaluate(box) == want, host.evaluate(box)
    host.click("#rotate")
    host.wait_for_timeout(500)
    shot(host, "42-旋轉畫面")
    # iPad 送來的畫面有換成直向：電腦自動跟著換，並留下紀錄
    ipad.evaluate("() => { const c = fakeScreen.canvas; [c.width, c.height] = [1640, 2360]; }")
    host.wait_for_function(f"() => {VIDEO}.videoHeight > {VIDEO}.videoWidth")
    expect(host.locator("#log")).to_contain_text("（直向）")
    host.wait_for_timeout(500)  # 等旋轉動畫播完
    assert host.evaluate(box) == flat, "畫面自己轉了，手動轉的角度要歸零"
    # 重新投放時回到沒有旋轉的樣子
    ipad.click("#stop")
    view(ipad, "ready")
    ipad.click("#start")
    wait_color(host, [200, 30, 30])
    assert host.evaluate(box) == flat, host.evaluate(box)


COLORS = {"紅": [200, 30, 30], "藍": [20, 60, 200], "綠": [30, 160, 60], "黃": [220, 190, 20], "紫": [140, 40, 180]}


def tile_count(host):
    return host.evaluate("document.querySelectorAll('.tile:not([hidden])').length")


def 多台並排_點一格放大(b):
    host = b.host()
    pads = {}
    for i, (name, rgb) in enumerate(COLORS.items(), 1):
        pads[name] = start_by_qr(b, host, "rgb({},{},{})".format(*rgb)) if i == 1 else None
        if i > 1:
            # 掃 QR Code 的都直接加入，不用電腦允許
            pad = b.ipad(link_of(host), "rgb({},{},{})".format(*rgb), scale=.5)
            view(pad, "ready")
            expect(host.locator("#ask")).to_be_hidden()
            pad.click("#start")
            pads[name] = pad
        expect(pads[name].locator("#cast-label")).to_have_text(f"你是 {i} 號", timeout=15000)
        wait_color(host, rgb, label=i)
    # 5 台排成 3×2，超過 4 台時每台改送小一點的畫面
    assert tile_count(host) == 5
    expect(host.locator("#roster .chip.on")).to_have_count(5)
    edge = "() => { const s = window.pcs?.at(-1)?.getSenders()[0]; return s?.getParameters().encodings[0].maxBitrate; }"
    pads["紫"].wait_for_function(f"() => ({edge})() === 2500000")
    host.mouse.move(300, 300)
    shot(host, "60-五台並排")
    shot(pads["紫"], "61-投放端號碼")
    # 點一格放大，那一台恢復高畫質；再點一次回到並排
    host.click('.tile[data-label="2"]', position={"x": 100, "y": 100})
    assert tile_count(host) == 1
    wait_color(host, COLORS["藍"])
    pads["藍"].wait_for_function(f"() => ({edge})() === 8000000")
    shot(host, "62-放大一格")
    host.click('.tile[data-label="2"]', position={"x": 100, "y": 100})
    assert tile_count(host) == 5
    # 有一台停止，其他的重新排好
    pads["藍"].click("#stop")
    expect(host.locator(".tile")).to_have_count(4)
    assert tile_count(host) == 4
    pads["紫"].wait_for_function(f"() => ({edge})() === 8000000")
    # 結束其中一格，只有那一台停止
    host.mouse.move(300, 300)
    host.locator('.tile[data-label="3"]').hover()
    host.click('.tile[data-label="3"] [data-close]')
    expect(pads["綠"].locator("#ready-message")).to_have_text("電腦端結束了投放。")
    expect(pads["黃"].locator("#cast-status")).to_have_text("正在投放")
    assert tile_count(host) == 3
    # 全部結束
    host.mouse.move(300, 300)
    host.click("#stop")
    expect(host.locator("#lobby")).to_be_visible()
    for name in ("紅", "黃", "紫"):
        view(pads[name], "ready")


def 一次一台_點名單切換(b):
    host = b.host()
    first = start_by_qr(b, host)
    wait_color(host, COLORS["紅"])
    second = start_by_qr(b, host, "rgb(20,60,200)")
    wait_color(host, COLORS["藍"], label=2)
    host.mouse.move(300, 300)
    host.click("#layout")
    expect(host.locator("#layout")).to_have_text("並排顯示")
    assert tile_count(host) == 1
    expect(second.locator("#cast-status")).to_have_text("排隊中", timeout=15000)
    # 投放中也能叫出 QR Code 讓別人加入
    host.click("#join-toggle")
    expect(host.locator("#join")).to_be_visible()
    expect(host.locator("#join-code")).to_have_text(re.sub(r"(\d{3})(\d{3})", r"\1 \2", code_of(host)))
    expect(host.locator("#join-title")).to_have_text("同學，這樣加入投放")
    expect(host.locator("#join li")).to_have_count(4)
    box = host.locator(".join-card").bounding_box()
    vw = host.viewport_size["width"]
    assert abs(box["x"] + box["width"] / 2 - vw / 2) < 4, "加入說明要在畫面正中央"
    shot(host, "63-一次一台與加入")
    host.click("#join-close")
    expect(host.locator("#join")).to_be_hidden()
    host.click("#join-toggle")
    expect(host.locator("#join")).to_be_visible()
    host.keyboard.press("Escape")
    expect(host.locator("#join")).to_be_hidden()
    host.click("#join-toggle")
    host.mouse.click(8, 8)
    expect(host.locator("#join")).to_be_hidden()
    host.click("#roster .chip:has-text('2 號')")
    wait_color(host, COLORS["藍"])
    expect(second.locator("#cast-status")).to_have_text("正在投放", timeout=15000)
    expect(first.locator("#cast-status")).to_have_text("排隊中", timeout=15000)
    # 鍵盤按 1 換回 1 號
    host.keyboard.press("1")
    wait_color(host, COLORS["紅"])
    expect(first.locator("#cast-status")).to_have_text("正在投放", timeout=15000)
    # 重新整理後記得是一次一台
    host.reload()
    wait_color(host, COLORS["紅"])
    expect(host.locator("#layout")).to_have_text("並排顯示")
    host.mouse.move(300, 300)
    host.click("#layout")
    wait_color(host, COLORS["藍"], label=2)
    assert tile_count(host) == 2


def iPad加Chromebook_用代碼還是要允許(b):
    host = b.host()
    start_by_qr(b, host)
    wait_color(host, COLORS["紅"])
    # Chromebook 一起投：手動輸入代碼的，還是要電腦核對號碼後允許
    pad = b.page("Chromebook", viewport={"width": 1366, "height": 768}, user_agent=CHROMEBOOK)
    pad.add_init_script(f"({FAKE_SCREEN})('rgb(20,60,200)')")
    pad.goto(BASE + "/send")
    pad.fill("#code-input", code_of(host))
    pad.click("#code-form button")
    expect(pad.locator("#busy-title")).to_have_text("等待電腦允許")
    host.click("#ask-yes")
    view(pad, "ready")
    pad.click("#start")
    wait_color(host, COLORS["藍"], label=2)
    wait_color(host, COLORS["紅"], label=1)


def 多台電腦同時使用_互不干擾(b):
    room_a, room_b = b.host(), b.host()
    assert code_of(room_a) != code_of(room_b)
    start_by_qr(b, room_a, "rgb(200,30,30)")
    ipad_b = start_by_qr(b, room_b, "rgb(20,60,200)")
    wait_color(room_a, [200, 30, 30])
    wait_color(room_b, [20, 60, 200])
    expect(room_a.locator("#ask")).to_be_hidden()
    # 其中一間教室結束，另一間不受影響
    ipad_b.click("#stop")
    expect(room_b.locator("#lobby")).to_be_visible()
    room_a.wait_for_timeout(1000)
    wait_color(room_a, [200, 30, 30])
    # 同一台 iPad 可以換到另一台電腦
    ipad_b.goto(BASE + link_of(room_b))
    view(ipad_b, "ready")


def 拒絕分享與不支援的裝置(b):
    host = b.host()
    ipad = b.ipad(link_of(host))
    view(ipad, "ready")
    ipad.evaluate("() => { navigator.mediaDevices.getDisplayMedia = async () => { throw new DOMException('x', 'NotAllowedError') } }")
    ipad.click("#start")
    expect(ipad.locator("#ready-message")).to_contain_text("還沒有開始投放")
    expect(ipad.locator("#start")).to_be_enabled()

    old = b.page("舊iPad", viewport={"width": 820, "height": 1180}, has_touch=True)
    old.add_init_script(
        "Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });"
        "Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });"
        "delete MediaDevices.prototype.getDisplayMedia;"
    )
    old.goto(BASE + "/")  # iPad 開首頁會自動轉到投放頁
    expect(old.locator("#unsupported-title")).to_have_text("這台 iPad 要先更新系統")
    assert old.url.endswith("/send"), old.url
    shot(old, "7-iPad系統太舊")


# ---------------------------------------------------------------- 登入與名單

# 直接開 WebSocket，回傳第一則訊息或關閉代碼
RAW_SOCKET = """
({ query, hello }) => new Promise((resolve) => {
  const ws = new WebSocket(location.origin.replace('http', 'ws') + '/api/room/246810' + query);
  ws.onopen = () => ws.send(JSON.stringify(hello));
  ws.onmessage = (e) => { resolve(JSON.parse(e.data).t); ws.close(); };
  ws.onclose = (e) => resolve(e.code);
})
"""
FAKE_HOST = {"t": "host", "token": "A" * 22, "key": "B" * 22, "fresh": True}


def 沒登入_不能接收(b):
    page = b.page("訪客", viewport={"width": 1440, "height": 810})
    b.ignore = "401"
    page.goto(BASE + "/")
    page.wait_for_url("**/login")
    expect(page.locator("#login")).to_be_enabled(timeout=15000)  # Google 登入程式有載入，沒被安全政策擋住
    shot(page, "8-登入頁")
    page.goto(BASE + "/send")
    assert call(page, "GET", "/api/me")["status"] == 401
    assert call(page, "GET", "/api/members")["status"] == 401
    assert call(page, "POST", "/api/members", {"emails": ["x@example.com"]})["status"] == 401
    assert call(page, "POST", "/api/login", {"idToken": "a.b.c"})["status"] == 401
    # 會改資料的要求只接受自己網站發出的。網域一樣、但 http 和 https 不同的也不行
    scheme, host = BASE.split("://")
    other = "http://" + host
    cases = [(BASE, 200), (f"{scheme}://{host}.example.com", 403), ("https://example.com", 403), (None, 403)]
    if scheme == "https":
        cases.append((other, 403))  # 本機的測試伺服器會把來源改寫成正式網址，測不出來，只在正式站檢查
    for origin, status in cases:
        assert logout_from(origin) == status, f"來源 {origin} 應該得到 {status}"
    # 跳過網頁直接連伺服器，也不能當接收端
    assert page.evaluate(RAW_SOCKET, {"query": "?role=host", "hello": FAKE_HOST}) == 4010
    assert page.evaluate(RAW_SOCKET, {"query": "", "hello": FAKE_HOST}) == 1008
    page.goto(BASE + "/admin")
    page.wait_for_url("**/login")


def 假造或過期的憑證_都拒絕(b):
    b.ignore = "401"
    page = b.page("攻擊者")
    page.goto(BASE + "/send")
    now = int(time.time())
    bad = {
        "別人的金鑰簽的": b.google.token(ADMIN, key="bad"),
        "別的專案": b.google.token(ADMIN, aud="other-project", iss="https://securetoken.google.com/other-project"),
        "已過期": b.google.token(ADMIN, exp=now - 5),
        "很久以前登入的": b.google.token(ADMIN, auth_time=now - 3600),
        "Email 沒驗證": b.google.token(ADMIN, email_verified=False),
        "不是 Google 登入": b.google.token(ADMIN, firebase={"sign_in_provider": "password"}),
        "宣稱不用簽章": b.google.token(ADMIN, header={"alg": "none", "kid": b.google.kid}),
        "不存在的金鑰": b.google.token(ADMIN, header={"alg": "RS256", "kid": "nope"}),
    }
    for name, token in bad.items():
        got = call(page, "POST", "/api/login", {"idToken": token})
        assert got["status"] == 401, f"{name} 應該被拒絕，實際 {got}"
    assert call(page, "GET", "/api/me")["status"] == 401


def 名單_加入後可用_移除後失效(b):
    b.ignore = "40"
    outsider = b.page("老師", viewport={"width": 1440, "height": 810})
    outsider.goto(BASE + "/send")
    got = call(outsider, "POST", "/api/login", {"idToken": b.google.token(TEACHER)})
    assert got["status"] == 403 and TEACHER in got["data"]["error"], got

    admin = b.host()
    admin.click("#account-admin")
    expect(admin.locator("#count")).to_have_text("名單上有 1 人")
    admin.fill("#add-emails", "不是信箱")
    admin.click("#add-form button")
    expect(admin.locator("#admin-message")).to_contain_text("不是正確的 Email")
    admin.fill("#add-emails", f" Teacher@Example.com ,second@example.com\n{ADMIN}")
    admin.click("#add-form button")
    expect(admin.locator("#count")).to_have_text("名單上有 3 人")
    shot(admin, "9-使用名單")

    teacher = b.host(TEACHER)
    expect(teacher.locator("#account-email")).to_have_text(TEACHER)
    expect(teacher.locator("#account-admin")).to_be_hidden()
    assert call(teacher, "GET", "/api/members")["status"] == 403
    assert call(teacher, "POST", "/api/members", {"emails": ["x@example.com"]})["status"] == 403
    start_by_qr(b, teacher)
    wait_color(teacher, [200, 30, 30])

    for email in (TEACHER, "second@example.com"):
        admin.click(f'[aria-label="移除 {email}"]')
        expect(admin.locator("#admin-message")).to_contain_text(f"已移除 {email}")
    expect(admin.locator("#count")).to_have_text("名單上有 1 人")
    assert call(teacher, "GET", "/api/me")["status"] == 401, "移除後登入應立刻失效"
    teacher.reload()
    teacher.wait_for_url("**/login")


def 指定網域_帳號直接登入(b):
    b.ignore = "40"
    page = b.page("外人")
    page.goto(BASE + "/send")
    # 學生、別的學校、長得像的網域都不行
    for domain in ("students.example.com", "example.com", "x.teachers.example.com", "evil-teachers.example.com", "teachers.example.com.example.org"):
        got = call(page, "POST", "/api/login", {"idToken": b.google.token("test@" + domain)})
        assert got["status"] == 403 and "@teachers.example.com" in got["data"]["error"], (domain, got)
    # 沒驗證過的 Email、自己簽的憑證也不行
    for bad in (b.google.token(SCHOOL_TEACHER, email_verified=False), b.google.token(SCHOOL_TEACHER, key="bad")):
        assert call(page, "POST", "/api/login", {"idToken": bad})["status"] == 401
    assert call(page, "GET", "/api/me")["status"] == 401

    teacher = b.host(SCHOOL_TEACHER.upper())  # 大小寫不影響
    expect(teacher.locator("#account-email")).to_have_text(SCHOOL_TEACHER)
    expect(teacher.locator("#account-admin")).to_be_hidden()
    expect(teacher.locator("#guest")).to_be_hidden()
    assert call(teacher, "GET", "/api/members")["status"] == 403, "老師不是管理員"
    start_by_qr(b, teacher)
    wait_color(teacher, [200, 30, 30])
    expect(teacher.locator("#timer")).to_be_hidden()

    # 就算曾經加入名單又移除，還是可以用，管理頁要說清楚
    admin = b.signed_in()
    admin.goto(BASE + "/admin")
    admin.fill("#add-emails", SCHOOL_TEACHER)
    admin.click("#add-form button")
    admin.click(f'[aria-label="移除 {SCHOOL_TEACHER}"]')
    expect(admin.locator("#admin-message")).to_contain_text("不在名單上也能登入")
    shot(admin, "41-名單頁的老師說明")


def set_password(admin, password):
    admin.goto(BASE + "/admin")
    admin.fill("#new-password", password)
    admin.click("text=更換密碼")


def by_password(b, password):
    """在登入頁輸入密碼"""
    page = b.page("密碼登入的電腦", viewport={"width": 1280, "height": 720})
    page.goto(BASE + "/login")
    page.fill("#password", password)
    page.click("text=用密碼登入")
    return page


def 密碼登入_管理員可以修改(b):
    b.ignore = "4"
    admin = b.signed_in()
    set_password(admin, "short")
    expect(admin.locator("#password-message")).to_contain_text("8 到 100 個字")
    set_password(admin, "test-first-password")
    expect(admin.locator("#password-message")).to_contain_text("密碼已更換")
    expect(admin.locator("#password-date")).to_contain_text("上次更換")
    shot(admin, "16-名單與密碼")

    wrong = by_password(b, "not-the-password")
    expect(wrong.locator("#login-message")).to_contain_text("密碼不正確")
    shot(wrong, "17-密碼錯誤")
    teacher = by_password(b, " test-first-password ")  # 複製時多帶到空白也可以
    expect(teacher.locator("#status-text")).to_have_text("等待裝置連線")
    expect(teacher.locator("#account-email")).to_have_text("密碼登入")
    expect(teacher.locator("#account-admin")).to_be_hidden()
    expect(teacher.locator("#guest")).to_be_hidden()
    assert call(teacher, "GET", "/api/members")["status"] == 403
    assert call(teacher, "POST", "/api/password", {"password": "teacher-changed-it"})["status"] == 403
    assert call(wrong, "POST", "/api/password", {"password": "outsider-changed-it"})["status"] == 401
    ipad = start_by_qr(b, teacher)
    wait_color(teacher, [200, 30, 30])
    ipad.click("#stop")

    # 換密碼後，用舊密碼登入的人立刻失效；網頁還開著也不能再接新的 iPad
    link = link_of(teacher)
    set_password(admin, "test-second-password")
    expect(admin.locator("#password-message")).to_contain_text("密碼已更換")
    assert call(teacher, "GET", "/api/me")["status"] == 401
    b.ipad(link, "rgb(20,60,200)")
    teacher.wait_for_url("**/login")
    assert call(wrong, "POST", "/api/login-password", {"password": "test-first-password"})["status"] == 401
    assert call(wrong, "GET", "/api/me")["status"] == 401

    # 一直猜會被擋下，這時連正確的密碼也不能試；Google 登入不受影響
    tries = wrong.evaluate("""async () => Promise.all(Array.from({ length: 30 }, (_, i) =>
      fetch('/api/login-password', { method: 'POST', body: JSON.stringify({ password: 'guess-' + i }) }).then((r) => r.status)))""")
    assert tries.count(401) == 19 and tries.count(429) == 11, tries  # 前面已經錯過 1 次
    assert call(wrong, "POST", "/api/login-password", {"password": "test-second-password"})["status"] == 429
    set_password(b.signed_in(), "test-third-password")
    expect(by_password(b, "test-third-password").locator("#status-text")).to_have_text("等待裝置連線")


def 登出失敗_會說清楚(b):
    b.ignore = "429"
    host = b.host()
    host.route("**/api/logout", lambda route: route.fulfill(status=429, body="{}"))
    host.click("#logout")
    expect(host.locator("#status-text")).to_contain_text("登出沒有成功")
    assert call(host, "GET", "/api/me")["status"] == 200


def 登出_房間關閉(b):
    b.ignore = "401"
    host = b.host()
    ipad = b.ipad(link_of(host))
    view(ipad, "ready")
    shot(host, "10-已登入的等待畫面")
    host.click("#logout")
    host.wait_for_url("**/login")
    expect(ipad.locator("#code-error")).to_contain_text("找不到這個代碼")
    assert call(host, "GET", "/api/me")["status"] == 401


# ---------------------------------------------------------------- 遊客模式

def guest_host(b, script=None):
    """沒登入的電腦，從登入頁按「先以遊客試用」進去。script：要改掉 host.js 的哪些地方"""
    b.ignore = "401"
    page = b.page("遊客電腦", viewport={"width": 1280, "height": 720})
    if script:
        swap_script(page, "host.js", script)
    page.goto(BASE + "/")
    page.wait_for_url("**/login")
    page.click("#try")
    expect(page.locator("#status-text")).to_have_text("等待裝置連線")
    expect(page.locator("#guest")).to_be_visible()
    expect(page.locator("#account")).to_be_hidden()
    return page


def swap_script(page, name, changes):
    """把網頁程式改掉再載入，假裝有人動過手腳"""
    text = page.context.request.get(f"{BASE}/{name}").text()
    for old, new in changes:
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    page.route(f"**/{name}", lambda route: route.fulfill(body=text, content_type="text/javascript"))


def 遊客_只能試用一次_一分鐘自動結束(b):
    host = guest_host(b)
    shot(host, "12-遊客等待畫面")
    ipad = b.ipad(link_of(host))
    view(ipad, "ready")
    expect(ipad.locator("#ready-limit")).to_contain_text("只有一次，共 1 分鐘")
    expect(ipad.locator("#ready-code")).to_contain_text(code_of(host)[:3])
    shot(ipad, "2b-iPad遊客已配對")

    # 第二間：電腦端的倒數被拿掉，也不回報開始，iPad 端自己要停
    cheat = guest_host(b, [("if (left <= 0) return trialOver();", ""), ("room.send({ t: 'started', from });", "")])
    cheat_ipad = b.ipad(link_of(cheat), scale=0.25)
    view(cheat_ipad, "ready")
    # 再一間：電腦端的倒數被拿掉，還一直重送「開始」想拖延時間
    replay = guest_host(b, [("if (left <= 0) return trialOver();", "for (const from of casts.keys()) room.send({ t: 'started', from });")])
    replay_ipad = b.ipad(link_of(replay), scale=0.25)
    view(replay_ipad, "ready")
    # 第三間：iPad 端的倒數被拿掉，也不回報開始，電腦端自己要停
    fair = guest_host(b)
    bad_ipad = b.page("改過的iPad", viewport={"width": 820, "height": 1180})
    bad_ipad.add_init_script(f"({FAKE_SCREEN})('rgb(200,30,30)', 0.25)")
    swap_script(bad_ipad, "send.js", [("if (left <= -LIMIT_GRACE_S) return trialOver();", ""), ("          room.send({ t: 'started' });", "")])
    bad_ipad.goto(BASE + link_of(fair))
    view(bad_ipad, "ready")

    ipad.click("#start")
    wait_color(host, [200, 30, 30])
    began = time.time()
    for pad, pc in ((cheat_ipad, cheat), (replay_ipad, replay), (bad_ipad, fair)):
        pad.click("#start")
        wait_color(pc, [200, 30, 30])
    expect(host.locator("#timer")).to_be_visible()
    host.wait_for_timeout(1000)
    assert 45 <= int(host.inner_text("#timer-left")) <= 59, host.inner_text("#timer-left")
    expect(ipad.locator("#cast-time")).to_have_text(re.compile(r"00:[45]\d"))
    shot(host, "13-遊客投放中")
    shot(ipad, "14-iPad遊客投放中")
    # 電腦重新整理，不能把時間重新算過
    host.reload()
    wait_color(host, [200, 30, 30])
    host.wait_for_timeout(1500)
    left, passed = int(host.inner_text("#timer-left")), time.time() - began
    assert left <= 62 - passed, f"重新整理後剩 {left} 秒，但已經過了 {passed:.0f} 秒"
    host.wait_for_timeout(max(0, int((53 - (time.time() - began)) * 1000)))
    expect(host.locator("#timer")).to_have_class(re.compile("soon"))

    expect(host.locator("#ask-title")).to_have_text("試用時間到了", timeout=15000)
    used = time.time() - began
    assert 55 < used < 64, f"投放了 {used:.1f} 秒"
    expect(host.locator("#lobby")).to_be_visible()
    view(ipad, "over")
    assert ipad.evaluate("fakeScreen.track.readyState") == "ended", "時間到後，iPad 應停止擷取"
    host.wait_for_timeout(900)
    shot(host, "15-遊客時間到")
    shot(ipad, "15b-iPad試用用完")
    # 只改其中一邊都沒有用
    view(cheat_ipad, "over")
    assert cheat_ipad.evaluate("fakeScreen.track.readyState") == "ended"
    view(replay_ipad, "over")
    assert replay_ipad.evaluate("fakeScreen.track.readyState") == "ended"
    expect(fair.locator("#ask-title")).to_have_text("試用時間到了", timeout=15000)
    expect(fair.locator("#stage")).to_be_hidden()

    # 這台電腦不能再試用：網頁、API、直接連伺服器都不行
    b.ignore = "40"
    host.goto(BASE + "/?guest")
    host.wait_for_url("**/login")
    expect(host.locator("#used")).to_be_visible()
    expect(host.locator("#try")).to_be_hidden()
    host.wait_for_timeout(900)
    shot(host, "20-試用過的登入頁")
    assert call(host, "POST", "/api/guest")["status"] == 403
    assert host.evaluate(RAW_SOCKET, {"query": "?role=host&guest", "hello": FAKE_HOST}) == 4011
    # 這台 iPad 換到另一台沒用過的電腦，也不能再試用
    other = guest_host(b)
    ipad.goto(BASE + link_of(other))
    view(ipad, "over")
    expect(other.locator("#paired")).to_be_hidden()


def 遊客_剩餘時間晚到_倒數照樣開始(b):
    """電腦重新整理後，iPad 的連線要求可能比伺服器的 ready 早到（正式站發生過，倒數就沒有出現）"""
    host = guest_host(b)
    ipad = start_by_qr(b, host)
    wait_color(host, [200, 30, 30])
    expect(host.locator("#timer")).to_be_visible()
    host.wait_for_timeout(4000)
    held = []

    def slow(ws):
        server = ws.connect_to_server()
        server.on_message(lambda m: held.append((ws, m)) if '"t":"ready"' in m else ws.send(m))

    host.route_web_socket(re.compile("/api/room/"), slow)
    host.reload()
    host.wait_for_timeout(3000)
    assert len(held) == 1, f"應該攔到一則 ready，實際 {len(held)} 則"
    held[0][0].send(held[0][1])
    wait_color(host, [200, 30, 30])
    expect(host.locator("#timer")).to_be_visible()
    assert 30 <= int(host.inner_text("#timer-left")) <= 58, host.inner_text("#timer-left")
    ipad.click("#stop")


def 遊客_換代碼不會重新計時(b):
    host = guest_host(b)
    ipad = start_by_qr(b, host)
    wait_color(host, [200, 30, 30])
    host.wait_for_timeout(1000)
    ipad.click("#stop")
    expect(host.locator("#lobby")).to_be_visible()
    host.wait_for_timeout(7000)
    host.click("#new-code")
    expect(host.locator("#status-text")).to_have_text("等待裝置連線")
    ipad.goto(BASE + "/guide")  # 換頁再回來，確定是重新載入
    ipad.goto(BASE + link_of(host))
    view(ipad, "ready")
    ipad.click("#start")
    wait_color(host, [200, 30, 30])
    expect(host.locator("#timer-left")).to_have_text(re.compile(r"^[1-4]\d$|^5[0-2]$"))


def 遊客和登入的人_房間分開(b):
    b.ignore = "401"
    host = guest_host(b)
    code = code_of(host)
    assert call(host, "GET", "/api/members")["status"] == 401, "遊客不能看名單"
    # 同一個分頁登入後，代碼要換掉，而且沒有時間限制
    assert call(host, "POST", "/api/login", {"idToken": b.google.token(ADMIN)})["status"] == 200
    host.goto(BASE + "/")
    expect(host.locator("#status-text")).to_have_text("等待裝置連線")
    expect(host.locator("#guest")).to_be_hidden()
    assert code_of(host) != code, "身分變了，代碼應該更換"
    ipad = start_by_qr(b, host)
    wait_color(host, [200, 30, 30])
    expect(host.locator("#timer")).to_be_hidden()
    expect(ipad.locator("#cast-limit")).to_be_hidden()


# ---------------------------------------------------------------- 使用教學

def 教學_翻頁與展開(b):
    page = b.page("教學", viewport={"width": 1280, "height": 720})
    page.goto(BASE + "/guide")
    b.ignore = "401"
    page.click("#home")  # 回得了首頁（沒登入會再轉到登入頁）
    page.wait_for_url("**/login")
    page.goto(BASE + "/guide")
    where, card = page.locator("#where"), page.locator(".step.now h2")
    expect(where).to_have_text("第 1 步，共 5 步")
    page.wait_for_timeout(2600)
    shot(page, "16-教學第1步")
    page.click("#next")
    expect(card).to_contain_text("掃描 QR Code")
    # 用滑鼠往左拖，翻到下一步；拖一點點會彈回來
    box = page.locator("#deck").bounding_box()
    x, y = box["x"] + box["width"] * 0.7, box["y"] + box["height"] * 0.4
    for distance, title in ((420, "開始投放"), (60, "開始投放"), (-420, "掃描 QR Code")):
        page.wait_for_timeout(900)
        page.mouse.move(x - max(0, -distance), y)
        page.mouse.down()
        for i in range(1, 11):
            page.mouse.move(x - max(0, -distance) - distance * i / 10, y)
            page.wait_for_timeout(30)
        if distance == 420:
            shot(page, "17-教學拖曳中")
        page.wait_for_timeout(150)
        page.mouse.up()
        expect(card).to_contain_text(title)
    for _ in range(3):
        page.keyboard.press("ArrowRight")
    expect(where).to_have_text("第 5 步，共 5 步")
    expect(page.locator("#next")).to_be_disabled()
    expect(page.locator("#dots .done")).to_have_count(4)
    page.click('#dots button >> nth=3')
    expect(card).to_contain_text("切換到要展示的 App")
    page.click('[name="mode"][value="all"]')
    for i in range(5):
        expect(page.locator(".step").nth(i)).to_be_visible()
    page.wait_for_timeout(900)
    if SHOTS:
        page.screenshot(path=str(SHOTS / "18-教學全部展開.png"), full_page=True)
    page.click("text=電腦顯示「連不上投放的裝置」")
    expect(page.locator("text=手機熱點")).to_be_visible()
    for link in page.locator("a").evaluate_all("(links) => links.filter((a) => a.origin === location.origin).map((a) => a.pathname)"):
        assert page.evaluate("(url) => fetch(url).then((r) => r.status)", link) == 200, link

    ipad = b.ipad("/guide")
    expect(ipad.locator("#where")).to_have_text("第 1 步，共 5 步")
    wide = ipad.evaluate("() => document.documentElement.scrollWidth - innerWidth")
    assert wide <= 0, f"iPad 直向時不能左右捲動，多了 {wide}"
    ipad.wait_for_timeout(1200)
    shot(ipad, "19-教學iPad")


# ---------------------------------------------------------------- iPad 上的其他瀏覽器、惡意連線

MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) "
BROWSERS = {
    "Safari": MAC + "Version/27.0 Safari/605.1.15",
    "Chrome": MAC + "CriOS/143.0.0.0 Version/27.0 Safari/605.1.15",
    "Edge": MAC + "Version/27.0 EdgiOS/143.0.0.0 Safari/605.1.15",
    "LINE": "Mozilla/5.0 (iPad; CPU OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/15.0.0",
    "這個瀏覽器": "Mozilla/5.0 (iPad; CPU OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
}


def iPad上的其他瀏覽器_改用Safari(b):
    host = guest_host(b)
    link = link_of(host)
    for name, ua in BROWSERS.items():
        pad = b.page(name, viewport={"width": 820, "height": 1180}, user_agent=ua, has_touch=True)
        pad.add_init_script(f"({FAKE_SCREEN})('rgb(200,30,30)')")
        pad.add_init_script("Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });"
                            "Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });")
        pad.goto(BASE + link)
        if name == "Safari":
            view(pad, "ready")
            pad.click('[data-view="ready"] [data-leave]')
            host.click("#new-code")
            expect(host.locator("#status-text")).to_have_text("等待裝置連線")
            link = link_of(host)
            continue
        view(pad, "browser")
        expect(pad.locator("#browser-text")).to_contain_text(name)
        assert pad.get_attribute("#open-safari", "href") == "x-safari-" + BASE + link, "要把通行碼一起交給 Safari"
        expect(host.locator("#paired")).to_be_hidden()  # 還沒配對，QR Code 留給 Safari 用
        if name == "Chrome":
            pad.wait_for_timeout(900)
            shot(pad, "21-iPad用Chrome開啟")
    pad.click("#use-anyway")
    view(pad, "ready")


FLOOD = """
({ code, texts, count }) => new Promise((resolve) => {
  const ws = new WebSocket(location.origin.replace('http', 'ws') + '/api/room/' + code + '?role=sender');
  ws.onopen = () => { for (let i = 0; i < count; i++) for (const t of texts) ws.send(t); };
  ws.onclose = (e) => resolve(e.code);
  setTimeout(() => resolve('沒有被關閉'), 8000);
})
"""


def 惡意連線_不影響房間(b):
    host = guest_host(b)
    ident = host.evaluate("JSON.parse(sessionStorage.getItem('host'))")
    bad = b.page("攻擊者")
    bad.goto(BASE + "/guide")
    assert bad.evaluate(FLOOD, {"code": ident["code"], "texts": ["null"], "count": 1}) == 1007
    # 佔著連線卻不說話
    bad.evaluate("(code) => { window.idle = Array.from({ length: 25 }, () => new WebSocket(location.origin.replace('http', 'ws') + '/api/room/' + code)); }", ident["code"])
    bad.wait_for_timeout(1500)
    ipad = b.ipad(link_of(host))
    view(ipad, "ready")
    # 配對好的裝置狂送訊息：用同一組通行碼連上，再洗訊息
    token = ipad.evaluate("localStorage.getItem('device')")
    hello = json.dumps({"t": "join", "token": token, "key": ident["key"]})
    ipad.goto(BASE + "/guide")
    assert bad.evaluate(FLOOD, {"code": ident["code"], "texts": [hello] + ['{"t":"signal","data":null}'] * 4, "count": 100}) == 1008
    expect(host.locator("#status-text")).to_have_text("等待裝置連線")


def 亂打的網址_只給網頁檔案(b):
    """不能讓不存在的網址也執行程式，否則隨便亂打就能把每天的免費額度用完"""
    page = b.page("訪客")
    b.ignore = "40"
    page.goto(BASE + "/no-such-page")
    expect(page.locator("h1")).to_have_text("找不到這個頁面")
    shot(page, "40-找不到頁面")
    GET = "async ([path, method]) => { const r = await fetch(path, { method }); return [r.status, r.headers.get('content-type') ?? '', (await r.text()).slice(0, 15)]; }"
    for path in ("/.env", "/README.md", "/src/auth.js", "/a/b/c?x=1"):
        status, kind, text = page.evaluate(GET, [path, "GET"])
        assert status == 404 and "text/html" in kind and text == "<!doctype html>", (path, status, kind, text)
    assert page.evaluate(GET, ["/no-such-page", "POST"])[0] in (404, 405)
    # /api/ 仍然由程式處理
    assert page.evaluate(GET, ["/api/no-such", "GET"])[2] == "找不到這個頁面"
    page.click("a.btn")
    page.wait_for_url("**/login")


def report(page, text, kind=None):
    """按右側（或 opener）的回報按鈕，等截圖好了再送出"""
    sheet = page.locator(".fb-sheet")
    expect(sheet).to_be_visible()
    expect(sheet.locator(".fb-preview [role=status]")).to_have_text("已附上目前畫面", timeout=15000)
    if kind:
        sheet.locator("#fb-kind").select_option(kind)
    sheet.locator("#fb-text").fill(text)
    sheet.locator(".fb-send").click()
    expect(sheet.locator(".fb-done")).to_be_visible(timeout=10000)
    expect(sheet).to_be_hidden(timeout=5000)


def 問題回報_送出與管理(b):
    mark = f"測試{int(time.time() * 1000) % 1000000}"
    host = b.host()
    ipad = start_by_qr(b, host)
    expect(ipad.locator("#cast-status")).to_have_text("正在投放", timeout=15000)
    wait_color(host, [200, 30, 30])
    # 電腦正在顯示投放畫面時，右側按鈕不出現（免得投影出去），改從連線資訊裡開
    expect(host.locator(".fb-btn")).to_be_hidden()
    ipad.click(".fb-btn")
    expect(ipad.locator("#fb-kind")).to_have_value("cast")
    report(ipad, f"{mark} iPad 投不上去")
    host.mouse.move(300, 300)
    host.click("#info-toggle")
    host.click("#report")
    report(host, f"{mark} 電腦畫面卡住", "bug")
    # 沒登入的人在教學頁也能送
    guide = b.page("教學", viewport={"width": 1280, "height": 800})
    guide.goto(BASE + "/guide")
    guide.click(".fb-btn")
    report(guide, f"{mark} 教學看不懂", "confused")

    # 伺服器會擋掉不對的內容，沒登入的人看不到清單
    b.ignore = "4"
    assert call(guide, "POST", "/api/feedback", {"kind": "hack", "text": "x"})["status"] == 400
    assert call(guide, "POST", "/api/feedback", {"kind": "bug", "text": "  "})["status"] == 400
    assert call(guide, "POST", "/api/feedback", {"kind": "bug", "text": "x", "shot": "data:image/svg+xml;base64,AAAA"})["status"] == 400
    assert call(guide, "GET", "/api/feedback")["status"] == 401
    teacher = b.signed_in(SCHOOL_TEACHER)
    assert call(teacher, "GET", "/api/feedback")["status"] == 403
    b.ignore = None

    host.goto(BASE + "/")
    expect(host.locator("#account-admin")).to_contain_text("回報")
    host.goto(BASE + "/admin")
    items = host.locator(".fb-item", has_text=mark)
    expect(items).to_have_count(3)
    pad = host.locator(".fb-item", has_text=f"{mark} iPad")
    expect(pad.locator(".fb-meta")).to_contain_text("投不上去或畫面停住")
    expect(pad.locator(".fb-meta")).to_contain_text("投放的裝置")
    expect(pad.locator(".fb-shot img")).to_have_count(1)
    pad.locator("summary").click()
    expect(pad.locator(".fb-ctx")).to_contain_text("/send")
    expect(pad.locator(".fb-ctx")).to_contain_text("擷取到螢幕")  # 投放端的連線紀錄
    pc = host.locator(".fb-item", has_text=f"{mark} 電腦")
    expect(pc.locator(".fb-meta")).to_contain_text(ADMIN)
    shot(host, "回報-管理頁")
    pc.get_by_role("button", name="處理好了").click()
    expect(host.locator(".fb-item", has_text=mark)).to_have_count(2)
    host.click("[data-fbf=done]")
    done = host.locator(".fb-item", has_text=f"{mark} 電腦")
    expect(done).to_have_count(1)
    done.get_by_role("button", name="刪除").click()
    done.get_by_role("button", name="確定刪除？（刪了不能復原）").click()
    expect(host.locator(".fb-item", has_text=f"{mark} 電腦")).to_have_count(0)
    # 收拾：把這次的其他兩則也刪掉
    host.click("[data-fbf=open]")
    for _ in range(2):
        item = host.locator(".fb-item", has_text=mark).first
        item.get_by_role("button", name="刪除").click()
        item.get_by_role("button", name="確定刪除？（刪了不能復原）").click()
    expect(host.locator(".fb-item", has_text=mark)).to_have_count(0)


PUBLIC_TESTS = [沒登入_不能接收, 亂打的網址_只給網頁檔案, 遊客_只能試用一次_一分鐘自動結束, 遊客_剩餘時間晚到_倒數照樣開始, 遊客_換代碼不會重新計時, iPad上的其他瀏覽器_改用Safari, 教學_翻頁與展開]
TESTS = [
    遊客_只能試用一次_一分鐘自動結束, 遊客_剩餘時間晚到_倒數照樣開始, 遊客_換代碼不會重新計時, 遊客和登入的人_房間分開, 教學_翻頁與展開,
    iPad上的其他瀏覽器_改用Safari, 惡意連線_不影響房間,
    亂打的網址_只給網頁檔案, 沒登入_不能接收, 假造或過期的憑證_都拒絕, 名單_加入後可用_移除後失效, 指定網域_帳號直接登入, 密碼登入_管理員可以修改,
    登出_房間關閉, 登出失敗_會說清楚,
    掃碼投放_結束, 配對標記_iPad離開就消失, 輸入代碼_允許, Chromebook_輸入代碼投放, 輸入代碼_拒絕與錯誤代碼, 等待中取消_詢問視窗會關閉, 更換代碼_舊連結失效,
    電腦重新整理_自動恢復, 配對伺服器斷線_畫面不中斷, 系統停止與暫停分享, 轉向_自動轉正, 轉向_手動旋轉,
    多台並排_點一格放大, 一次一台_點名單切換, iPad加Chromebook_用代碼還是要允許,
    多台電腦同時使用_互不干擾,
    拒絕分享與不支援的裝置,
    問題回報_送出與管理,
]


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    failed = 0
    with sync_playwright() as p:
        browser = p.chromium.launch()
        local = BASE.startswith("http://localhost")
        tests = TESTS if local else PUBLIC_TESTS
        google = FakeGoogle(browser) if local else None
        for test in tests:
            bench = Bench(browser, google)
            try:
                test(bench)
                assert not bench.errors, "網頁有錯誤：" + "；".join(bench.errors)
                print(f"通過  {test.__name__}")
            except Exception as err:  # noqa: BLE001  逐項回報，不因一項失敗就停
                failed += 1
                line = "、".join(str(f.lineno) for f in __import__("traceback").extract_tb(err.__traceback__) if f.filename == __file__ and f.name != "main")
                print(f"失敗  {test.__name__}（第 {line} 行）\n      {str(err)[:900]}")
                if bench.errors:
                    print("      網頁錯誤：", bench.errors[:5])
            finally:
                bench.close()
        browser.close()
    print(f"\n{len(tests) - failed}/{len(tests)} 項通過")
    return failed


if __name__ == "__main__":
    sys.exit(main())
