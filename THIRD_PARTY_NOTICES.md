# 第三方程式的授權

## public/qr.js（QR Code 編碼器）

取自 [qrcode-terminal](https://github.com/gtanner/qrcode-terminal) 0.12.0 內附的 QRCode for JavaScript。

- qrcode-terminal：Apache License 2.0，全文見 [licenses/qrcode-terminal-LICENSE.txt](licenses/qrcode-terminal-LICENSE.txt)
- QRCode for JavaScript：Copyright (c) 2009 Kazuhiko Arase，MIT 授權，http://www.d-project.com/
- 修改的地方：把多個檔案合併成一個瀏覽器可以直接載入的模組，並加上輸出 SVG 路徑的 `qrPath()`

「QR Code」是 DENSO WAVE INCORPORATED 的註冊商標。

## public/vendor/html2canvas.min.js（回報問題時截圖）

html2canvas 1.4.1，Copyright (c) 2012 Niklas von Hertzen，MIT 授權。全文見 [public/vendor/THIRD-PARTY-NOTICES.md](public/vendor/THIRD-PARTY-NOTICES.md)。

## Google 登入

登入頁會從 `www.gstatic.com` 載入 Firebase JavaScript SDK（Apache License 2.0）。這個專案沒有附上它的程式碼。

Google 的標誌屬於 Google LLC，只用在登入按鈕上。
