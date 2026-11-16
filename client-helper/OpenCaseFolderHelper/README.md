# 售服端案件資料夾 Helper

此 helper 註冊 `servicedesk-open-folder://` URI，讓售服系統在**售服電腦**開啟案件附件資料夾。

它只接受單一案件資料夾名稱，並從本機設定檔讀取固定 UNC 根目錄；網頁無法傳入其他 UNC 主機、本機磁碟或 `..` 路徑。

## 建置與安裝

在此資料夾以 PowerShell 執行：

```powershell
.\Build-OpenCaseFolderHelper.ps1
.\Install-OpenCaseFolderHelper.ps1 -AttachmentRoot '\\DESKTOP-SERVER\售服附件'
```

若不想手動開 PowerShell，可直接雙擊 `Install-OpenCaseFolderHelper.cmd`。安裝來源資料夾必須同時包含此檔、`Install-OpenCaseFolderHelper.ps1` 與 `publish\OpenCaseFolderHelper.exe`。

安裝會寫入目前 Windows 使用者的 `HKCU\Software\Classes\servicedesk-open-folder`，不需要系統管理員權限。每台售服電腦都需各自安裝一次。

## 使用與退回方式

案件詳細頁的「售服端開啟資料夾」會先複製 UNC 路徑，再呼叫 helper。若 helper 尚未安裝，使用者仍可直接在檔案總管貼上已複製的 UNC 路徑。
