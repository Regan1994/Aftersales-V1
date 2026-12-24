using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class ServiceDeskLauncher
{
    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new HostWindow());
    }
}

internal sealed class HostWindow : Form
{
    private readonly Label status;
    private readonly Label urlLabel;
    private readonly Button backupButton;
    private readonly Button closeButton;
    private readonly System.Windows.Forms.Timer timer;
    private readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    private const string Url = "http://127.0.0.1:8080";
    private Process server;
    private bool closing;
    private bool backupPending;
    private int probing;

    public HostWindow()
    {
        Text = "售服系統";
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        ClientSize = new Size(260, 170);
        Font = new Font("Microsoft JhengHei", 10);

        var heading = new Label { Text = "售服系統", Font = new Font("Microsoft JhengHei", 14, FontStyle.Bold),
            Location = new Point(12, 15), Size = new Size(236, 30), TextAlign = ContentAlignment.MiddleCenter };
        status = new Label { Text = "正在啟動服務…", Location = new Point(12, 53), Size = new Size(236, 23),
            TextAlign = ContentAlignment.MiddleCenter };
        urlLabel = new Label { Text = Url, Location = new Point(12, 76), Size = new Size(236, 23),
            TextAlign = ContentAlignment.MiddleCenter };
        backupButton = new Button { Text = "手動備份", Location = new Point(16, 118), Size = new Size(108, 30), Enabled = false };
        closeButton = new Button { Text = "關閉程式", Location = new Point(136, 118), Size = new Size(108, 30) };
        Controls.AddRange(new Control[] { heading, status, urlLabel, backupButton, closeButton });

        backupButton.Click += delegate { RequestBackup(); };
        closeButton.Click += delegate { Close(); };
        FormClosing += ConfirmClose;
        Shown += delegate { StartServer(); };
        timer = new System.Windows.Forms.Timer { Interval = 2000 };
        timer.Tick += delegate { ProbeServer(); };
    }

    private void OnUi(Action action)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(action); } catch (InvalidOperationException) {}
    }

    private void ShowMessage(string text) {
        MessageBox.Show(this, text, "售服系統", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private void StartServer()
    {
        try
        {
            var info = new ProcessStartInfo("node.exe", "server.js --host-control");
            info.WorkingDirectory = root;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            info.EnvironmentVariables["SERVICE_DESK_HOST"] = "0.0.0.0";
            info.EnvironmentVariables["SERVICE_DESK_PORT"] = "8080";
            server = new Process { StartInfo = info, EnableRaisingEvents = true };
            server.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data != null && e.Data.StartsWith("HOST_CONTROL ")) {
                    string payload = e.Data.Substring(13);
                    OnUi(delegate { HandleControlReply(payload); });
                }
            };
            server.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data == null) return;
                if (e.Data.Contains("EADDRINUSE")) OnUi(delegate { ShowMessage("連接埠已被其他程式使用。"); });
                else if (e.Data.Contains("MODULE_NOT_FOUND")) OnUi(delegate { ShowMessage("找不到售服程式檔。"); });
            };
            server.Exited += delegate { OnUi(delegate {
                timer.Stop();
                backupButton.Enabled = false;
                if (closing) { Close(); return; }
                status.Text = "伺服器已停止";
                if (String.IsNullOrEmpty(status.Text)) status.Text = "請確認 Node.js 與售服程式設定。";
            }); };
            if (!server.Start()) throw new InvalidOperationException("無法啟動 Node.js。");
            server.BeginOutputReadLine();
            server.BeginErrorReadLine();
            timer.Start();
            ProbeServer();
        }
        catch (Exception e)
        {
            if (server != null) { server.Dispose(); server = null; }
            status.Text = "啟動失敗";
            ShowMessage(e.Message);
        }
    }

    private void ProbeServer()
    {
        if (closing || server == null || server.HasExited || Interlocked.Exchange(ref probing, 1) != 0) return;
        ThreadPool.QueueUserWorkItem(delegate {
            bool ready = false;
            try {
                var request = (HttpWebRequest)WebRequest.Create(Url + "/api/health");
                request.Timeout = 1000;
                request.Proxy = null;
                using (var response = (HttpWebResponse)request.GetResponse()) ready = response.StatusCode == HttpStatusCode.OK;
            } catch {}
            finally { Interlocked.Exchange(ref probing, 0); }
            OnUi(delegate {
                if (closing || server == null || server.HasExited) return;
                status.Text = ready ? "伺服器運行中" : "正在啟動服務…";
                backupButton.Enabled = ready && !backupPending;
            });
        });
    }

    private void RequestBackup()
    {
        if (server == null || server.HasExited || backupPending) return;
        try {
            backupPending = true;
            backupButton.Enabled = false;
            status.Text = "正在建立備份…";
            server.StandardInput.WriteLine("backup");
            server.StandardInput.Flush();
        } catch (Exception e) {
            backupPending = false;
            ShowMessage("備份失敗：" + e.Message);
        }
    }

    private void HandleControlReply(string payload)
    {
        try {
            var data = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(payload);
            if (Convert.ToString(data["type"]) != "backup") return;
            backupPending = false;
            bool ok = Convert.ToBoolean(data["ok"]);
            ShowMessage(ok ? "備份完成：" + Convert.ToString(data["file"]) : "備份失敗：" + Convert.ToString(data["error"]));
        } catch { backupPending = false; ShowMessage("無法辨識備份回覆。"); }
    }

    private void ConfirmClose(object sender, FormClosingEventArgs e)
    {
        if (server == null || server.HasExited) { timer.Stop(); return; }
        e.Cancel = true;
        if (closing) return;
        if (MessageBox.Show(this, "確定要關閉售服伺服器嗎？其他電腦將無法使用系統。", "關閉程式",
            MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        closing = true;
        status.Text = "正在關閉伺服器…";
        backupButton.Enabled = false;
        closeButton.Enabled = false;
        try { server.StandardInput.WriteLine("shutdown"); server.StandardInput.Flush(); }
        catch (Exception error) { ShowMessage(error.Message); }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            if (timer != null) timer.Dispose();
            if (server != null) server.Dispose();
        }
        base.Dispose(disposing);
    }
}
