# LINE 群組通知：一次性無網域測試

本流程在**售服伺服器 `DESKTOP-SERVER`**操作；售服或業務電腦不需要安裝 GPT、cloudflared 或設定憑證。目的只是在 LINE 回傳的簽章驗證 webhook 中取得群組通知目標，完成後立即停止公開入口。

## 開始前

- 先將本輪部署包中的 `server.js`、`line-webhook-gateway.js` 與本文件覆蓋到正式專案，保留 `data`、`attachments`、`backups`。
- 確認 `npm start` 與 `http://127.0.0.1:8080/api/health` 正常。
- 在 LINE Developers 的 Messaging API 頁面確認「Allow bot to join group chats」已啟用。
- 不要把 Channel secret、access token 或任何 ID 貼到聊天、截圖、Git 或文件。

## 1. 在伺服器設定 LINE 密鑰

以系統管理員身分開啟 PowerShell。下方指令會隱藏輸入，並將值只保存為 Machine 環境變數：

```powershell
$secure = Read-Host 'Paste LINE Channel secret' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { [Environment]::SetEnvironmentVariable('SERVICE_DESK_LINE_CHANNEL_SECRET', [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr), 'Machine') } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }

$secure = Read-Host 'Paste LINE Channel access token' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { [Environment]::SetEnvironmentVariable('SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN', [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr), 'Machine') } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
```

重新啟動售服系統，讓 Node.js 讀取新環境變數。不要手動設定 `SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID`；系統會從有效 webhook 自動取得並保存在伺服器本機資料目錄。

## 2. 啟動安全的本機 gateway

開啟**另一個** PowerShell 視窗，切換到售服專案資料夾後執行：

```powershell
$env:SERVICE_DESK_LINE_GATEWAY_UPSTREAM = 'http://127.0.0.1:8080'
node .\line-webhook-gateway.js
```

若售服系統不是監聽 `127.0.0.1:8080`，將上方位址改成伺服器實際私有 IPv4 與連接埠。不要使用公開網址。此 gateway 只監聽本機 `127.0.0.1:8787`，只會轉送 `POST /line/webhook`；其他任何路徑都回應 404。

## 3. 取得暫時 HTTPS 網址

下載 Cloudflare 官方 Windows 版 `cloudflared` 到伺服器的暫存資料夾後，在**第三個** PowerShell 視窗執行：

```powershell
.\cloudflared.exe tunnel --url http://127.0.0.1:8787
```

終端機會顯示一個 `https://...trycloudflare.com` 位址。不要分享這個網址；它僅在此命令持續執行時有效。

## 4. LINE Developers 設定與群組測試

1. 在 Messaging API 的 Webhook settings，把網址設為：`https://...trycloudflare.com/line/webhook`。
2. 按 Verify，確認成功後開啟 Use webhook。
3. 建立測試 LINE 群組並加入官方帳號。
4. 回到伺服器，確認售服服務仍執行；此時群組目標已安全寫入 `data\line-webhook-target-id.txt`。**不要開啟、複製或傳送檔案內容。**
5. 在售服系統新增一則測試留言；群組應收到通知。

## 5. 立即關閉暫時入口

成功或失敗後都在 gateway 與 cloudflared 的 PowerShell 視窗按 `Ctrl+C`，關閉兩個程式。接著在 LINE Developers 清除 temporary webhook URL 並關閉 Use webhook。

售服系統之後仍可主動傳送 LINE 通知；不需要持續執行 cloudflared 或公開網址。
