using System.Diagnostics;
using System.Drawing;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace ServiceDeskNotificationHelper;

internal sealed record HelperConfig(string ServerUrl, string DeviceToken, int PollSeconds = 60, int Cursor = 0);
internal sealed record NotificationItem(int Id, string CaseId, string CreatedAt, string AuthorRole);
internal sealed record PollData(List<NotificationItem> Items, int NextCursor);
internal sealed record PollResponse(PollData Data);

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        try
        {
            Application.Run(new NotificationContext(ReadConfig()));
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "售服內網通知", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static HelperConfig ReadConfig()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "ServiceDeskNotificationHelper.json");
        if (!File.Exists(path)) throw new FileNotFoundException("找不到通知小工具設定檔。請重新執行安裝程式。", path);
        var config = JsonSerializer.Deserialize<HelperConfig>(File.ReadAllText(path));
        if (config is null || string.IsNullOrWhiteSpace(config.DeviceToken) || !Uri.TryCreate(config.ServerUrl, UriKind.Absolute, out var server) || !IsInternalServer(server))
            throw new InvalidOperationException("通知小工具設定無效，伺服器必須是公司內網位址。");
        return config with { ServerUrl = server.GetLeftPart(UriPartial.Authority), PollSeconds = Math.Clamp(config.PollSeconds, 30, 300), Cursor = Math.Max(0, config.Cursor) };
    }

    private static bool IsInternalServer(Uri server)
    {
        if (server.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(server.UserInfo)) return false;
        var host = server.Host;
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".local", StringComparison.OrdinalIgnoreCase) || !host.Contains('.')) return true;
        if (!IPAddress.TryParse(host, out var address) || address.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork) return false;
        var bytes = address.GetAddressBytes();
        return bytes[0] == 10 || bytes[0] == 192 && bytes[1] == 168 || bytes[0] == 172 && bytes[1] is >= 16 and <= 31;
    }

    private sealed class NotificationContext : ApplicationContext
    {
        private readonly string _configPath = Path.Combine(AppContext.BaseDirectory, "ServiceDeskNotificationHelper.json");
        private readonly HttpClient _http = new(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(10) };
        private readonly NotifyIcon _icon;
        private readonly System.Windows.Forms.Timer _timer;
        private HelperConfig _config;
        private bool _polling;
        private bool _reportedUnavailable;

        public NotificationContext(HelperConfig config)
        {
            _config = config;
            _http.DefaultRequestHeaders.Add("x-service-desk-device-token", config.DeviceToken);
            var menu = new ContextMenuStrip();
            menu.Items.Add("開啟售服系統", null, (_, _) => OpenServiceDesk());
            menu.Items.Add("結束通知小工具", null, (_, _) => ExitThread());
            _icon = new NotifyIcon { Icon = SystemIcons.Information, Text = "售服內網通知", Visible = true, ContextMenuStrip = menu };
            _icon.BalloonTipClicked += (_, _) => OpenServiceDesk();
            _timer = new System.Windows.Forms.Timer { Interval = config.PollSeconds * 1000 };
            _timer.Tick += async (_, _) => await PollAsync();
            _timer.Start();
            _ = PollAsync();
        }

        private async Task PollAsync()
        {
            if (_polling) return;
            _polling = true;
            try
            {
                var response = await _http.GetFromJsonAsync<PollResponse>($"{_config.ServerUrl}/api/notification-devices/poll?after={_config.Cursor}");
                if (response?.Data is null) return;
                foreach (var item in response.Data.Items)
                {
                    var role = item.AuthorRole switch { "sales" => "業務", "service" => "售服", "admin" => "管理者", _ => "人員" };
                    _icon.ShowBalloonTip(8000, "售服系統有新留言", $"案件 {item.CaseId}：{role}新增留言。", ToolTipIcon.Info);
                }
                if (response.Data.NextCursor > _config.Cursor)
                {
                    _config = _config with { Cursor = response.Data.NextCursor };
                    SaveConfig();
                }
                _reportedUnavailable = false;
            }
            catch (HttpRequestException)
            {
                if (!_reportedUnavailable) _icon.ShowBalloonTip(5000, "售服內網通知", "暫時無法連線到內網售服系統，將稍後重試。", ToolTipIcon.Warning);
                _reportedUnavailable = true;
            }
            catch (Exception)
            {
                // Keep retrying quietly; notification details must not be written to a local log.
            }
            finally { _polling = false; }
        }

        private void SaveConfig()
        {
            var temporary = _configPath + ".tmp";
            File.WriteAllText(temporary, JsonSerializer.Serialize(_config));
            File.Move(temporary, _configPath, true);
        }

        private void OpenServiceDesk()
        {
            Process.Start(new ProcessStartInfo(_config.ServerUrl) { UseShellExecute = true });
        }

        protected override void ExitThreadCore()
        {
            _timer.Stop();
            _icon.Visible = false;
            _icon.Dispose();
            _http.Dispose();
            base.ExitThreadCore();
        }
    }
}
