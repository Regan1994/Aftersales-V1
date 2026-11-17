# 售服系統｜Process-Update11-LINE 群組通知交接

更新日期：2026-11-17（Asia/Taipei）
專案：`C:\Users\TJR_\Documents\ChatGPT\售服`
目前分支：`Process-Update9-Line`
目前 HEAD：`0916e7f feat: complete open folder and message attachment permissions`

## 本輪結論

內網 Windows 通知小工具實機效果不符使用需求，改以 LINE 群組作為案件留言通知管道。

已在正式伺服器完成一次性的安全群組收件地址取得與 LINE Push Message 實測：售服系統新增測試留言後，測試 LINE 群組已成功收到通知。

取得收件地址只在一次性測試中使用臨時 HTTPS webhook；後續案件通知是伺服器主動呼叫 LINE API，**不需要**網域、Cloudflare Tunnel、公開網址或持續 webhook。

## 已完成的正式伺服器設定

- 已設定伺服器 Machine 環境變數：
  - `SERVICE_DESK_LINE_CHANNEL_SECRET`
  - `SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN`
- 群組收件地址已由通過 LINE 簽章驗證的 webhook 寫入伺服器本機 `data\line-webhook-target-id.txt`。
- 絕不可開啟、複製、貼出、記錄或提交該檔案內容；不得在 Codex、Git、文件、截圖或通訊軟體中傳送任何 token、secret、User ID、Group ID 或臨時網址。
- 伺服器會在重新啟動後從此受保護的本機檔案讀取群組目標；不需要將 ID 寫入環境變數。

## 一次性 webhook 測試的安全設計

- `line-webhook-gateway.js` 僅監聽伺服器本機 `127.0.0.1:8787`。
- gateway 只允許 `POST /line/webhook`，其他所有路徑回應 404；它不會公開售服首頁、API、附件、`data`、`backups` 或 SQLite。
- Cloudflare Quick Tunnel 僅用於取得群組目標。其網址在 `cloudflared` 停止後立即失效。
- 正式伺服器應確認 gateway 與 `cloudflared` 均已停止，並在 LINE Developers Console 關閉 `Use webhook`、移除 temporary webhook URL。這不影響既有群組的 LINE 推播。

## 目前的 LINE 通知內容

原型第一次實測採用較詳細訊息；使用者確認需改為更精簡、避免傳送客戶名稱、人名與留言內容。

新版通知格式：

```text
🔔 售服有新留言
案件：SV-xxxx
業務已留言，請查看系統。
```

最後一行的角色依實際留言者動態顯示為「業務／售服／管理者已留言」。

## 最新部署包：新建案件與留言通知（已驗收）

檔案：

`outputs\ServiceDesk-deploy-20261117-line-new-case-notifications.zip`

SHA-256：

```text
A96F5FCE986FB1B9955A1710B155DEE722D9B6031E0E7364771866CF8F06F9C8
```

用途：將正式伺服器的 `server.js` 更新為精簡 LINE 通知格式，並讓業務、售服與管理者建立新案件時皆會通知群組。部署時停止 Node 服務，只覆蓋程式檔，保留 `data`、`attachments`、`backups`；重啟後以測試案件建立一筆新案件驗收。此包不含資料庫、附件、備份、憑證或案件資料。

前一版群組取得／安全 gateway 部署包：

`outputs\ServiceDesk-deploy-20261117-line-group-test.zip`

SHA-256：

```text
6FD348A33C6CEEECC9748443023AE07F699049AC368F9591387B39DD3BF5F420
```

## 後續運作與限制

- 官方帳號留在目前通知群組即可。
- 官方帳號不是聊天機器人：LINE 群組內一般文字不會自動回覆；只有售服系統新增案件留言時才會推播。
- 若未來更換成另一個 LINE 群組，必須再一次性啟用安全 webhook，取得新群組的收件地址；目前設計只使用一個通知目標。
- 若想完全停用 LINE 通知，清除／移除 `SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN` 後重啟售服系統即可。保留 `data`、`attachments`、`backups` 不會影響既有案件；不應直接刪除 SQLite 或資料目錄。
- 在正式資料庫新增的測試案件與測試留言會保留，請由管理介面依一般流程處理；不要直接修改 SQLite。

## 本機程式變更與驗證

本輪新增／調整：

- `server.js`
  - LINE Push Message 與簽章驗證 webhook。
  - 群組目標安全擷取與重新啟動後的本機讀取。
  - 最終採用精簡通知內容，不包含客戶名稱、人名或留言內容。
  - 新建案件與新增留言均會推播；管理者以整體資料儲存路徑建立案件時也包含在內。
  - Windows 內網通知裝置 API（既有原型）。
- `line-webhook-gateway.js`：只轉送安全 webhook 的本機 gateway。
- `LINE_WEBHOOK_TEST.md`：沒有 GPT 的伺服器端一次性測試操作說明。
- `test/post-demo.test.js`：LINE 通知 payload、簽章驗證與內網裝置通知測試。

已通過：

```powershell
npm test
npm run check
node --check line-webhook-gateway.js
node -e "const s=require('fs').readFileSync('dist/index.html','utf8');const a=s.indexOf('<script>')+8;const b=s.lastIndexOf('</script>');new Function(s.slice(a,b));console.log('inline JS syntax OK')"
git diff --check
```

結果：`npm test` 3/3 通過；伺服器、gateway 與前端語法檢查通過；差異檢查通過。`WINDOWS_DEPLOYMENT.md` 的 LF/CRLF 提示為既有換行格式警告。

## 正式主機驗收結果

- LINE 群組通知已確認：新增留言與新建案件皆可收到精簡通知。
- 伺服器本機可開啟、其他電腦一度無法連線，原因是服務僅綁定本機介面；已在正式伺服器設定 Machine 環境變數 `SERVICE_DESK_HOST=0.0.0.0` 與 `SERVICE_DESK_PORT=8080`，並允許 `192.168.0.0/24` 內網存取 TCP 8080。
- 其他內網電腦使用 `http://192.168.0.187:8080` 連線；不開放網際網路或做連接埠轉發。

## Git 狀態與保護事項

本文件建立前，已追蹤但未提交的修改：

```text
M WINDOWS_DEPLOYMENT.md
M dist/index.html
M server.js
M test/post-demo.test.js
```

另有 `line-webhook-gateway.js`、`LINE_WEBHOOK_TEST.md`、Windows helper、部署包、交接文件與 `.codex-*` 等既有未追蹤檔案，全部保留。

- 使用者已完成本輪驗收並同意建立 commit；是否 push 仍須依使用者後續指示。
- 不要自行切換分支、reset、checkout、刪除未追蹤檔案或覆蓋 `data`、`attachments`、`backups`。
- 完成精簡格式的正式主機驗收、使用者整理細部規格並確認後，才更新交接文件、建立 commit 與依使用者指示 push。

## 下一個對話開場文字

> 請接續售服系統 LINE 群組通知。先閱讀 `PROCESS_UPDATE11_LINE_GROUP_NOTIFICATION_HANDOFF_2026-11-17.md`、`PROCESS_UPDATE10_INTERNAL_NOTIFICATION_HELPER_HANDOFF_2026-11-17.md`、`DEVELOPMENT_WORKFLOW.md` 與 `WINDOWS_DEPLOYMENT.md`，再確認 Git 分支、HEAD 與未提交修改。LINE 群組通知已實測成功，群組收件地址只存在正式伺服器受保護的本機檔案；不得索取、顯示、記錄或提交 token、secret、User ID、Group ID 或 temporary URL。最新部署包是 `outputs\\ServiceDesk-deploy-20261117-line-new-case-notifications.zip`，已在正式主機驗收。不可建立持續外網入口、公開內網服務、附件、資料或備份；不要自行 push、切換分支、reset、checkout 或刪除未追蹤檔案。
