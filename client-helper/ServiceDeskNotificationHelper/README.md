# 售服內網通知小工具

此工具只向公司內網售服伺服器輪詢通知摘要；不需要 Cloudflare、公開網址或 LINE。

## 建置與安裝

1. 在開發電腦執行 `Build-ServiceDeskNotificationHelper.ps1`。
2. 將 `Install-ServiceDeskNotificationHelper.cmd`、`Install-ServiceDeskNotificationHelper.ps1` 與 `publish\ServiceDeskNotificationHelper.exe` 保持原有資料夾結構，交給要接收通知的 Windows 使用者。
3. 系統管理者在售服系統的「人員管理」建立該電腦的通知裝置，複製一次性顯示的裝置憑證。
4. 使用者雙擊 `Install-ServiceDeskNotificationHelper.cmd`，輸入內網售服網址與裝置憑證。憑證輸入不會顯示。

工具只顯示案號與留言角色；不接收客戶名稱、留言內容或附件。每 60 秒輪詢一次，並在目前 Windows 使用者登入時自動啟動。

若不再使用，雙擊 `Uninstall-ServiceDeskNotificationHelper.cmd`；它會停止小工具、移除目前使用者的自動啟動設定與本機裝置憑證。
