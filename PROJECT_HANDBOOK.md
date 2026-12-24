# 售服系統交接手冊

更新日期 2026-12-23（台北時間）

## 1. 接手摘要

本系統供公司內網管理售服案件、業務與售服溝通、結案分類及分析。Windows 主機執行 Node.js，使用者透過瀏覽器連線。資料集中存於主機 SQLite 與附件目錄。

- GitHub 倉庫 [Aftersales-V1](https://github.com/Regan1994/Aftersales-V1)
- 交接工作分支 `Process-Update11-excel`
- 建立本手冊時的程式基準 `0733c96`，已推送至同名遠端分支。後續提交請以 Git 實際紀錄為準。
- 畫面版次 `Process-Update11-excel`，位於 `dist/index.html`。
- 正式主機是否已部署最新程式仍待現場確認。

## 2. 新電腦接手

1. 安裝 Git、Node.js 24 LTS 及 Codex。專案使用 Node.js 內建 SQLite，建議統一使用 Node.js 24 LTS。
2. 請倉庫管理者授予 GitHub 倉庫讀取權限。需要推送時也需寫入權限。透過 Git Credential Manager 或 GitHub 登入授權。
3. 在 PowerShell 選擇存放專案的目錄，執行以下指令。若資料夾已存在，先確認其 Git 狀態。

```powershell
git clone --branch Process-Update11-excel https://github.com/Regan1994/Aftersales-V1.git ServiceDesk
Set-Location ServiceDesk
git status --short --branch
git log -1 --oneline
git remote -v
node --version
npm run check
npm test
```

目前無外部 npm 套件依賴。若將來新增套件，請依倉庫中的套件鎖定檔安裝。

4. 在 Codex 開啟此資料夾，讓它讀取 `AGENTS.md` 與本手冊。可貼上以下文字。

> 請接手售服系統。先閱讀 AGENTS.md、PROJECT_HANDBOOK.md 與 WINDOWS_DEPLOYMENT.md，核對目前分支、提交及工作區狀態。保留既有資料。先釐清我提出的操作問題，取得修改範圍同意後再實作，完成後依手冊檢查並更新版次紀錄。

GitHub 提供程式與文件。正式案件、附件、備份及密碼設定須由公司依授權另行移交。新電腦可先用獨立測試資料開發；接手正式主機需另有主機與資料權限。

## 3. 設計理念

- 以案件為中心，將客戶回報、處理過程、附件與結案資訊集中在同一處。
- 將案件狀態、目前處理方、提案者及目前負責人分開，保留工作流與人員責任。
- 問題分類採分類族群與細項，責任歸屬採部門與原因，方便累積歷史知識及分析。
- 以伺服器驗證角色與資料，畫面控制協助使用者理解可執行的操作。
- 由單一 Node.js 服務管理 SQLite，其他電腦透過 HTTP 存取，避免多人直接寫入資料庫檔案。
- 歷史資料盡量保留相容性。缺少新欄位的舊案件由使用者補填，避免自行推測。

## 4. 操作與權限

登入先選部門，再選人員。人員分為系統管理者、售服、國內業務與國外業務。國內及國外業務的案件權限相同。管理者可設定人員的個人密碼，登入者可修改自己的密碼。新密碼為八位數字。

1. 業務或售服建立案件，填寫客戶、機型、訂單、保修卡號及出貨工廠等資料。出貨工廠為必選。
2. 業務交由售服查證，售服整理處理結果後回報業務確認。流程可反覆進行。
3. 案件狀態為新建、處理中、已結案或作廢。另以目前處理方與待辦提示顯示下一步。
4. 業務或管理者依權限結案，填寫處理情況。問題分類與責任歸屬可依結案畫面選填。每案最多五組責任歸屬。
5. 案件留言支援圖片、影片及文件附件。圖片與影片可預覽，文件可下載。
6. 透過同類型問題、責任探討及出貨工廠分析查看案件。分析清單提供篩選與分頁。

系統管理者可管理人員密碼及改派案件。業務可管理主檔、備份還原等管理項目，案件修改受目前負責人限制。售服可處理案件、留言及附件，編輯既有案件時部分客戶與訂單欄位受限制。訪客可查閱資料。各操作的最終限制請查看 `server.js` 對應 API。

## 5. 程式架構

| 位置 | 用途 |
| --- | --- |
| `server.js` | HTTP API、登入與權限、SQLite 結構及遷移、案件流程、附件、備份與通知 |
| `dist/index.html` | 前端版面、樣式、互動、清單及分析 |
| `src/xlsx.js` | Excel 檔案產生，包含 ZIP 與 UTF-8 檔名處理 |
| `test/server.test.js`、`test/post-demo.test.js` | 伺服器與流程回歸測試 |
| `line-webhook-gateway.js` | LINE webhook 閘道 |
| `client-helper/OpenCaseFolderHelper` | Windows 售服端開啟附件資料夾工具及安裝說明 |
| `WINDOWS_DEPLOYMENT.md` | Windows 部署、備份與維護 |
| `售服系統.exe`、`ServiceDeskLauncher.cs` | Windows 主機控制視窗與啟動程式 |
| `Build-ServiceDeskLauncher.ps1` | 使用 Windows .NET Framework 編譯啟動程式 |
| `啟動售服系統.cmd`、`ServiceDeskHostControl.ps1` | 備用啟動與錯誤診斷 |

主要資料包括案件、客戶、機型、分類族群與細項、零件、人員、責任部門與原因、保修卡、留言及附件索引。案件的 `owner` 為提案者，`assignedTo` 為目前負責人，`currentHandler` 為處理方，`shippingFactory` 為出貨工廠。欄位與 API 以程式定義為準。

## 6. 本機開發與檢查

在獨立開發環境設定首次啟動所需的管理者密碼環境變數，方式見部署文件。切勿使用正式密碼或正式資料做日常開發。啟動使用 `npm start`，預設僅監聽本機 8080。

```powershell
npm test
npm run check
node -e "const s=require('fs').readFileSync('dist/index.html','utf8');const a=s.indexOf('<script>')+8;const b=s.lastIndexOf('</script>');new Function(s.slice(a,b));console.log('inline JS syntax OK')"
git diff --check
```

畫面修改後以實際角色操作新增、編輯、轉交、結案與篩選。涉及 API 時檢查拒絕情境。修改附件須確認上傳、下載與預覽；Excel 匯出須用 Microsoft Excel 開啟確認。

完成驗收後更新本手冊的版次紀錄與待辦。確認目標分支及遠端，只暫存本輪檔案，依授權 commit 與 push。

## 7. 部署及資料移交

正式部署前停止服務，備份 SQLite、附件與備份目錄，並由授權管理者保管環境設定。依公司程序安全移交。更新程式後啟動服務，確認 `/api/health`、登入、附件及匯出。

- 預設正式資料位於 `data`、`attachments`、`backups`，實際路徑可能由環境設定覆寫。
- JSON 備份與 SQLite 快照不包含附件檔案。移轉時須另行備份附件並保留相對路徑。
- 每日 22:00 由執行中的服務建立 SQLite 快照，最多保留 30 份。另需公司異地備份。
- LINE 通知設定由授權管理者在主機安全配置。不得將 token、secret、識別值、密碼或暫時網址放入 Git。
- 不覆蓋或刪除正式資料與設定。還原前確認備份完整並依部署文件操作。

## 8. 版次與修改紀錄

畫面版次沿用工作分支名稱。每輪記錄日期、分支、提交、修改摘要、驗收與待辦。提交編號可由 `git log` 查詢。

| 日期 | 版本或提交 | 修改內容 |
| --- | --- | --- |
| 2026-12-23 | Process-Update11-excel 本輪 | 主機控制視窗改為置中小型布局，使用 Windows 視窗程式啟動並隱藏主控台 |
| 2026-12-23 | Process-Update11-excel 本輪 | 暫時隱藏案件詳情的手動 LINE 群組提醒按鈕；保留 API，僅保留新建案件後自動通知 |
| 2026-12-23 | Process-Update11-excel 本輪 | 新增 Windows 主機控制視窗，顯示運行狀態與本機網址；加入手動 SQLite 備份、完整性檢查及安全關閉 |
| 2026-12-23 | `0733c96` / `Process-Update11-excel` | 出貨工廠必選、總覽與工廠分析；留言支援 PDF、Office 文件；保修卡號顯示及搜尋；分類畫面調整；移除測試標記操作 |
| 2026-12-08 | `Process-Update11-excel` 開發紀錄 | 分類族群與責任分析、AI 知識庫匯出、Excel 產生修正 |
| 2026-12-07 | `02937e5` | 個人登入、部門分類、密碼管理與案件改派 |
| 2026-11 | `7ea4626`、`b02581a` | Excel ZIP 旗標修正與 LINE 新案件通知 |
| 2026-11 | `0916e7f`、`337c4fb` | Windows 資料夾工具、案件留言媒體附件 |

較早版本請參考 Git 歷史及歷史交接文件。舊文件內的分支、部署包與待辦可能已過期。

## 9. 驗收狀態與待辦

最近一次交接紀錄中，`npm test` 3/3、伺服器檢查、前端語法及差異檢查均通過。Git 曾提示換行格式轉換。

主機控制視窗是本輪新增內容，尚未在 Windows 主機實際操作驗收。部署前需開啟控制視窗，確認健康狀態、建立兩份手動備份且檔案互不覆蓋、確認備份完整性訊息、取消一次關閉確認，以及確認關閉後健康端點停止回應。也需確認手動備份不會被每日自動備份輪替刪除。

正式主機部署結果尚未確認。現場需確認 Word、Excel、PDF 上傳下載，圖片影片預覽，保修卡號搜尋，以及三種 Excel 匯出能正常開啟。AI 知識庫匯出含自由輸入文字，交給外部 AI 前須人工檢查敏感資訊。

最新部署包曾命名為 `ServiceDesk-deploy-20261217-warranty-overview.zip`，部署包不隨本次 Git 程式交接提供。可由已提交程式依部署說明更新主機。
