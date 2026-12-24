# 售服系統內網共用版：Windows 部署與維護

目前功能分支的流程與權限以 `USABILITY_REFINEMENT_HANDOFF.md` 為準；本文件只負責部署、備份與維護。業務／管理者視為同一組管理權限，售服可處理案件但不能管理主檔、密碼、備份還原、測試資料清理或刪除整筆案件。

本系統由一台 Windows 伺服器執行 Node.js 服務，瀏覽器只透過 HTTP 存取服務；不要讓其他電腦直接開啟或共同寫入 SQLite 檔案。

案件圖片、影片及留言文件附件會由伺服器存放在專案下的 `attachments` 目錄，使用者不需要直接共用或修改這個目錄。附件單檔上限目前為 200 MB；JSON 資料備份與 SQLite 備份都不包含附件檔案。

保修卡與機台對應會包含在 JSON 資料備份中。測試資料清理器只會刪除案件表單明確標記為測試的案件及其附件；清理前需輸入確認文字並再次確認，未標記案件不受影響。

## 首次安裝

1. 在伺服器安裝 Node.js 24 LTS 或更新版本。
2. 將專案放到固定目錄，例如 `C:\ServiceDesk`。
3. 在 PowerShell 設定首次管理者密碼（至少 8 個字元）：

   ```powershell
   [Environment]::SetEnvironmentVariable('SERVICE_DESK_ADMIN_PASSWORD', '請改成正式密碼', 'Machine')
   ```

   密碼只會在第一次啟動時轉成雜湊值寫入 `data\service-desk.sqlite`；不會寫入原始碼、HTML、Git 或 JSON 備份。完成首次啟動後，可移除這個 Machine 環境變數。

   首次以管理者登入後，到「人員管理」建立業務、售服名單，並設定兩組共用密碼。業務與售服不使用個人帳號；問答紀錄中的提問者、回覆者需手動選取。業務登入後與管理者具有相同的管理權限；售服維持案件處理權限，但不能維護主檔或執行資料管理操作。若暫時無法使用管理者畫面，也可以在兩組密碼尚未建立時，分別以 `SERVICE_DESK_SALES_PASSWORD` 與 `SERVICE_DESK_SERVICE_PASSWORD` 環境變數設定初始密碼（同樣至少 8 個字元）。

4. 設定服務要使用的內網介面與連接埠。若伺服器有固定內網 IP，建議指定該 IP，不要綁定所有介面：

   ```powershell
   [Environment]::SetEnvironmentVariable('SERVICE_DESK_HOST', '192.168.1.20', 'Machine')
   [Environment]::SetEnvironmentVariable('SERVICE_DESK_PORT', '8080', 'Machine')
   ```

5. 在專案目錄啟動並確認：

   ```powershell
   npm start
   Invoke-RestMethod http://192.168.1.20:8080/api/health
   ```

   健康檢查應回傳 `ok: true`。使用者網址例如 `http://192.168.1.20:8080`。

也可以直接雙擊專案內的 `售服系統.exe`。它會開啟小型置中的控制視窗，顯示運行狀態與本機網址，提供手動備份及安全關閉。網址供查看，系統登入請使用原有登入入口。其他電腦使用伺服器的 IPv4 位址連線。關閉視窗右上角 X 會先詢問是否停止服務。若需在命令視窗查看啟動錯誤，可使用 `啟動售服系統.cmd`。

## Windows 防火牆

只允許公司內網網段存取 8080；以下範例的 `192.168.1.0/24` 請依公司網路調整：

```powershell
New-NetFirewallRule -DisplayName '售服系統內網 8080' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8080 -RemoteAddress 192.168.1.0/24
```

不要把連接埠轉發到網際網路，也不要把 `data`、`backups` 或 `attachments` 目錄設為 Windows 共用資料夾供使用者直接存取。

## 開機自動啟動

可用工作排程器建立「開機時執行」工作，執行檔為 `C:\Program Files\nodejs\node.exe`，引數為 `C:\ServiceDesk\server.js`，工作目錄為 `C:\ServiceDesk`。以服務帳號執行，並讓該帳號只需要讀寫專案的 `data`、`backups` 與 `attachments` 目錄。

案件詳細資料中的「開啟資料夾」會在伺服器電腦呼叫 Windows Explorer。若工作排程器使用沒有互動桌面的服務帳號，資料夾可能不會顯示；檔案上傳、下載與儲存仍可正常運作。

更新程式前先停止工作，保留 `data`、`backups` 和 `attachments`；更新後重新啟動並檢查 `/api/health`。不要刪除 SQLite 檔案來「重置」資料，若要清空資料請先由管理者下載備份並另行確認。

## 備份與還原

- 伺服器依其本機時區，每天晚上 22:00 建立一次 SQLite 快照於 `backups`；程式每分鐘檢查一次。若伺服器停機錯過時間，重啟後會補做一次，不會逐日補多份。最多保留最近 30 份 SQLite 快照。必須讓伺服器在排定時間持續執行，或在停機後重新啟動，備份才會發生。
- 主機控制視窗的「手動備份」會建立獨立 SQLite 快照，並以 SQLite `integrity_check` 驗證。手動快照不受每日自動備份的 30 份輪替影響。
- 管理者登入後使用「資料備份」下載 JSON；伺服器同時在 `backups` 建立 SQLite 快照。
- `POST /api/restore` 會在覆蓋前自動建立 SQLite 快照，並以交易方式還原；驗證或寫入失敗會回復資料庫。
- `backups` 位於同一台伺服器，無法防止整台設備或磁碟故障；如需異地保護，另由公司既有備份程序複製到不同磁碟。
- 還原前先確認備份檔格式為 `service-desk-backup`、版本 `1`，並使用管理者介面匯入。

## 維護檢查

```powershell
npm run check
Invoke-RestMethod http://127.0.0.1:8080/api/health
Get-ChildItem .\data, .\backups, .\attachments
```

## LINE 內部通知（第一階段）

LINE 通知預設為關閉；設定 Channel access token 並重新啟動售服系統後，新建案件會推播通知。案件詳情的手動群組提醒按鈕目前隱藏，原有通知 API 保留。留言本身不會自動推播。

```text
SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN
```

建立群組通知前，另需設定只供伺服器使用的 webhook 簽章密鑰：

```text
SERVICE_DESK_LINE_CHANNEL_SECRET
```

- `SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN`：LINE Messaging API 的 Channel access token。不得寫入原始碼、Git、部署 ZIP 或交接文件。
- `SERVICE_DESK_LINE_CHANNEL_SECRET`：LINE Developers 的 Channel secret，只用於驗證 `POST /line/webhook` 的 `x-line-signature`；不得寫入原始碼、Git、部署 ZIP、交接文件或 log。
- 未設定、設定不完整，或 LINE 暫時傳送失敗時，案件留言仍會正常儲存；系統只會略過通知或記錄失敗訊息。

`POST /line/webhook` 只接受有效簽章的 LINE webhook。驗證成功的群組收件地址會由伺服器寫入受保護的本機 `data\line-webhook-target-id.txt`，不會出現在 HTTP 回應或 log。正式通知會直接由伺服器呼叫 LINE Push API，不需要持續 webhook、公開網址或將收件地址設為環境變數。不得讀取、貼上或以電子郵件傳送該收件地址。

請在伺服器以系統管理員 PowerShell 設定，將尖括號中的值替換為實際值：

```powershell
[Environment]::SetEnvironmentVariable('SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN', '<LINE token>', 'Machine')
```

設定後重新啟動售服系統。不要截圖、貼上或以電子郵件傳送 token。

小工具預設每 60 秒查詢一次。業務電腦只接收售服／管理者新增的留言；售服電腦只接收業務／管理者新增的留言；管理者電腦接收全部新留言。

訪客可以查看、搜尋、篩選、開啟詳細資料與列印。案件狀態只保留「新建、處理中、已結案、作廢」；等待客戶、等待零件、待確認、退回等舊狀態會歸入「處理中」。案件另以「目前處理方」標示業務或售服，轉交流程使用明確的「交由售服查證」與「回報業務確認」按鈕。業務與售服登入後都能看到全部案件，兩組角色都能填寫案件與處理資料、回覆或編輯溝通紀錄、填寫結案責任，以及管理案件附件；結案按鈕只允許業務／管理者。一般案件儲存不會暗中新增或修改客戶、機型主檔。業務與管理者可調整客戶、機型、問題類別、零件清單、人員名單等主檔，也可刪除案件、備份與還原；售服不能執行這些管理操作。三種 Excel 可匯出所選案件或全部案件。權限由伺服器端執行，不僅是畫面隱藏按鈕。
