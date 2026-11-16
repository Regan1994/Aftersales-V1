using System.Diagnostics;
using System.Text.Json;

namespace OpenCaseFolderHelper;

internal sealed record HelperConfig(string AttachmentRoot);

internal static class Program
{
    private const string Scheme = "servicedesk-open-folder";

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var request = ParseRequest(args);
            var root = ReadAndValidateRoot();
            var folderName = ReadAndValidateFolder(request);
            var target = Path.GetFullPath(Path.Combine(root, folderName));
            if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("資料夾位置不在允許的共用根目錄下。");
            if (!Directory.Exists(target))
                throw new DirectoryNotFoundException($"找不到案件資料夾：{target}");

            var explorer = new ProcessStartInfo("explorer.exe") { UseShellExecute = true };
            explorer.ArgumentList.Add(target);
            Process.Start(explorer);
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "售服案件資料夾", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }

    private static Uri ParseRequest(string[] args)
    {
        if (args.Length != 1 || !Uri.TryCreate(args[0], UriKind.Absolute, out var request) || !string.Equals(request.Scheme, Scheme, StringComparison.OrdinalIgnoreCase) || !string.Equals(request.Host, "open", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("無效的售服資料夾開啟要求。");
        return request;
    }

    private static string ReadAndValidateRoot()
    {
        var configPath = Path.Combine(AppContext.BaseDirectory, "OpenCaseFolderHelper.json");
        var config = JsonSerializer.Deserialize<HelperConfig>(File.ReadAllText(configPath));
        var root = config?.AttachmentRoot?.Trim().TrimEnd('\\', '/');
        if (string.IsNullOrWhiteSpace(root) || !root.StartsWith("\\\\", StringComparison.Ordinal) || root.Contains("..", StringComparison.Ordinal))
            throw new InvalidOperationException("Helper 的共用根目錄設定無效。");
        var normalized = Path.GetFullPath(root);
        if (!normalized.StartsWith("\\\\", StringComparison.Ordinal) || normalized.Count(character => character == '\\') < 3)
            throw new InvalidOperationException("Helper 的共用根目錄必須是 UNC 共用路徑。");
        return normalized.TrimEnd('\\');
    }

    private static string ReadAndValidateFolder(Uri request)
    {
        var values = System.Web.HttpUtility.ParseQueryString(request.Query);
        var folder = values.Get("folder");
        if (values.Count != 1 || string.IsNullOrWhiteSpace(folder) || folder is "." or ".." || folder.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || folder.Contains('\\') || folder.Contains('/'))
            throw new InvalidOperationException("案件資料夾名稱無效。");
        return folder;
    }
}
