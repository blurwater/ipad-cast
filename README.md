# 投吧!畫面~｜iPad、Chromebook 無線投放到電腦

![投吧!畫面~ 的標誌](public/og.png)

iPad 畫面，一掃就上大螢幕。電腦開網頁會顯示 QR Code，iPad 掃描後按「開始投放」，畫面就出現在電腦上。Chromebook 輸入代碼也能投放。

- 兩邊都不用安裝程式，也不用接線
- 不必在同一個網路
- 只有接收的電腦要登入，iPad 和 Chromebook 不用
- 可以多台同時投放，讓學生展示作業：最多 9 台並排，也可以一次一台輪流
- 畫面用 WebRTC 在兩台裝置之間加密傳送，伺服器看不到，也不會儲存
- 可以架在 Cloudflare 的免費方案上
- 原始碼公開，**只限非商業使用**，學校可以自由使用和修改

| 電腦等待連線 | 投放中 |
|---|---|
| ![電腦畫面上的 QR Code 和 6 位數代碼](docs/lobby.png) | ![電腦上顯示 iPad 的畫面](docs/casting.png) |

## 使用前先看一下

- iPad 需要 **iPadOS 27 以上**，並用 **Safari** 開啟。更早的版本沒有開放網頁擷取螢幕。
- 按「開始投放」後，iPad 跳出的系統畫面依版本不同：iPadOS 27.3 是白色全螢幕畫面（左上角有紅點），點一下白色畫面；27.2 是「螢幕共享」視窗，要點「共享整個螢幕」。只分享 Safari 的話，切到別的 App 投放就會停止。
- Chromebook 用 Chrome 投放。學校管理的 Chromebook，要管理員允許螢幕擷取。
- 只有畫面，沒有聲音。
- 有版權保護的影片（Netflix 等）可能會是黑畫面。
- iPad 停在投放網頁時轉向，電腦上的畫面會自動轉正。在其他 App 裡轉向時可能不會，請在電腦上按「旋轉畫面」。
- 教室有觸控大螢幕時，先投放到電腦，再把電腦畫面接到大螢幕比較方便，盡量不要直接用大螢幕內建的瀏覽器。
- 兩邊的網路如果擋住直接連線，會停在「連不上 iPad」。解法見下面的「中繼伺服器」。

## 架設自己的網站

需要一個 Cloudflare 帳號、一個 Google 帳號，電腦上要有 [Node.js](https://nodejs.org/)。用免費方案就可以。主控台的按鈕名稱可能會改，位置大致相同。

### 一、設定 Google 登入（Firebase）

1. 到 [Firebase 主控台](https://console.firebase.google.com/) 建立一個新專案。建議不要和其他網站共用。
2. 左側「Authentication」→「開始使用」→ 登入方式選「Google」→ 啟用。
3. 「專案設定」→「您的應用程式」→ 新增網頁應用程式，會看到 `apiKey`、`authDomain`、`projectId`、`appId`。
4. 把這四個值填進 `public/firebase-config.js`。

### 二、修改設定

打開 `wrangler.toml`：

| 設定 | 填什麼 |
|---|---|
| `ADMIN_EMAIL` | 您的 Google 帳號。這個人是管理員 |
| `FIREBASE_PROJECT_ID` | 和 `projectId` 一樣 |
| `TEACHER_DOMAIN` | 選用。整個學校網域都能直接登入時才填，例如 `teachers.example.edu.tw`。**不要填 `gmail.com`**，否則所有人都能登入 |
| `name` | 選用。網站的名稱，會出現在網址裡 |

### 三、部署

在這個資料夾執行：

```
npx wrangler@4 login
```

```
npx wrangler@4 deploy
```

完成後會顯示網址，像 `https://ipad-cast.您的帳號.workers.dev`。

### 四、讓 Google 登入認得這個網址

1. Firebase 主控台 →「Authentication」→「設定」→「授權網域」，加入上面的網址（不含 `https://`）。
2. 建議再到 Google Cloud 主控台 →「API 和服務」→「憑證」，把這把金鑰限制成只能從 `https://您的網址/*` 和 `https://您的專案ID.firebaseapp.com/*` 使用。

### 五、第一次登入

1. 用管理員的 Google 帳號登入，按首頁下方的「名單與密碼」。
2. 把要使用的人加入名單，或設定一組共用密碼。沒設定密碼之前，不能用密碼登入。
3. 用 iPad 實際投放一次。

### 選用：貼到 FB、LINE 時顯示預覽圖

把 `public/` 裡 `index.html`、`login.html`、`send.html`、`guide.html` 的 `https://cast.example.com` 換成您的網址，再部署一次。

### 選用：使用自己的網域

網域要先加到 Cloudflare。照 `wrangler.toml` 裡的說明打開 `routes`，重新部署，再做一次步驟四。

## 使用方式

1. 電腦用 Chrome 或 Edge 開啟網址並登入，建議再按「全螢幕」。
2. iPad 用相機掃描 QR Code，用 Safari 開啟。也可以在 Safari 輸入網址和 6 位數代碼，兩邊號碼一樣再到電腦上按「允許」。
3. iPad 按「開始投放」，依上面的說明點一下白色畫面或「共享整個螢幕」，再按 Home 鍵回到桌面，切到要用的 App。
4. 要讓更多學生加入，在電腦上按「讓更多裝置加入」，畫面中央會出現 QR Code 和學生步驟。超過一台時，可以切換「並排顯示」或「一次一台」，點一格就放大。
5. 結束時，在任一邊按「停止投放」或「結束投放」。公用電腦用完請按「登出」，瀏覽器的 Google 帳號也要登出。

從 Chromebook 投放：用 Chrome 開啟 `您的網址/send`，輸入 6 位數代碼，電腦按「允許」後，按「開始投放」並選「整個螢幕」。

沒有登入的人可以用遊客身分試用一次，共 1 分鐘。網站的 `/guide` 有圖文教學。

網頁右側有「回報問題」按鈕，會附上目前畫面的截圖。管理員在「名單與密碼」頁看回報。

## 中繼伺服器（選用）

預設讓兩台裝置直接連線。如果防火牆擋住，電腦會一直停在「連不上 iPad」，這時才需要中繼：

1. Cloudflare 後台 → Realtime → TURN Server → 建立金鑰。
2. 執行下面兩行，分別貼上金鑰 ID 和密鑰。不要把它們寫進檔案。

```
npx wrangler@4 secret put TURN_KEY_ID
```

```
npx wrangler@4 secret put TURN_KEY_API_TOKEN
```

## 流量與費用

投放的畫面走兩邊自己的網路，最高 8 Mbps，一小時最多約 3.6 GB。用手機熱點時要注意用量。

| 項目 | 免費額度（2026-12 查詢，以官方公告為準） | 超過會怎樣 |
|---|---|---|
| Cloudflare Workers 請求 | 每天 10 萬次 | 免費方案會暫停到隔天，不會扣錢 |
| Cloudflare Durable Objects | 每天 10 萬次、13,000 GB-s | 同上 |
| Google 登入（Firebase） | 每月 5 萬人 | 一般學校用不到 |
| 中繼伺服器 TURN（沒設定就不會用到） | 每月 1,000 GB | 每 GB 0.05 美元 |

公開網址後，建議在 Cloudflare 的安全規則幫 `/api/` 加上請求次數限制（要使用自己的網域才能設定）。

## 程式結構

| 檔案 | 做什麼 |
|---|---|
| `public/host.js` | 電腦端：開房間、顯示 QR Code、接收並顯示畫面 |
| `public/send.js` | 投放端（iPad、Chromebook）：擷取螢幕、送出畫面 |
| `public/common.js` | 兩邊共用：代碼、與配對伺服器的連線和自動重連 |
| `public/fx.js` | 畫面特效。只是裝飾，不影響投放 |
| `public/qr.js` | QR Code 編碼器（第三方程式） |
| `public/login.js`、`public/admin.js` | 登入頁、名單與密碼管理頁 |
| `public/feedback.js`、`src/feedback.js` | 回報問題：網頁上的按鈕和截圖、伺服器的存取。`NotifyFeed` 是給另一支寄通知信的 Worker 用的，沒設定就用不到 |
| `public/vendor/html2canvas.min.js` | 回報時截圖用（第三方程式） |
| `public/guide.html`、`guide.css`、`guide.js` | 圖文教學 |
| `src/worker.js` | 配對伺服器（Cloudflare Worker＋Durable Object），每個代碼一個房間 |
| `src/auth.js` | 驗證 Google 登入與密碼、登入狀態、使用名單、遊客試用紀錄 |

## 安全設計

- 有沒有登入由伺服器檢查。沒登入就只能開有時間限制的遊客房間。
- 密碼只存加鹽的雜湊值。同一個網路 10 分鐘內錯 20 次，會暫停密碼登入。
- 會改資料的要求和配對連線，只接受自己網站發出的。
- 掃 QR Code 的裝置會直接加入。輸入代碼的，要在電腦上核對號碼再按「允許」。
- 按「更換代碼」，之前的 QR Code 立刻失效。

做不到的事：
- 清除瀏覽資料或用無痕視窗，可以再試用一次遊客模式。
- `TEACHER_DOMAIN` 裡的帳號不能個別停用。
- 有人大量送請求時，當天的免費額度可能會用完。

## 測試

需要 Python 3。第一次先安裝：

```
pip install playwright pillow
```

```
playwright install chromium
```

先開本機伺服器，再開另一個視窗執行測試：

```
npx wrangler@4 dev --port 8799 --ip 127.0.0.1 --var GOOGLE_JWKS_URL:http://127.0.0.1:8798/jwks --var ADMIN_EMAIL:admin@example.com --var FIREBASE_PROJECT_ID:test-project --var TEACHER_DOMAIN:teachers.example.com
```

```
python tests/e2e.py
```

測試用畫布代替 iPad 的螢幕。系統的螢幕分享視窗、切換 App 後的行為，要用真的 iPad 確認。

## 授權

[PolyForm Noncommercial 1.0.0](LICENSE)，原作者：瓦特老師。

- 可以：學校、政府機關、公益團體和個人，在非商業用途下使用、修改、分享。
- 不可以：用在商業用途，例如拿去販售、收費提供服務，或放進商業產品。想商業使用，請先取得原作者同意。
- **一定要標註原作者**，做法見下一節。

以上是重點說明，正式內容以 [LICENSE](LICENSE) 的英文條款為準。

### 標註原作者

複製、修改、分享，或架成自己的網站時：

1. 附上 [LICENSE](LICENSE)，並保留裡面和每個檔案裡「Required Notice」開頭的那一行。這是授權條款的規定。
2. 網頁頁尾的「原作者：瓦特老師」和連結請留著，讓使用的人看得到。
3. 在文章、簡報或研習中介紹時，可以直接用這一句：

```
投吧!畫面~（iPad 無線投放），原作者：瓦特老師，https://github.com/blurwater/ipad-cast
```

第三方程式的授權見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
