using System.IO;
using System.Reflection;

namespace TokenUsageCenter;

internal static class EmbeddedRuntime
{
    public sealed record RuntimePaths(string Root, string NodeExe, string ServerJs, string DashboardHtml);

    public static RuntimePaths Prepare()
    {
        var version = Assembly.GetExecutingAssembly().GetName().Version?.ToString() ?? "1.0.0.0";
        var executable = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "TokenUsageCenter.exe");
        var stamp = File.Exists(executable) ? File.GetLastWriteTimeUtc(executable).Ticks.ToString() : "dev";
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TokenUsageCenter", "runtime", $"{version}-{stamp}");
        Directory.CreateDirectory(root);
        var node = Path.Combine(root, "node.exe");
        var server = Path.Combine(root, "server.js");
        var dashboard = Path.Combine(root, "dashboard.html");
        ExtractIfNeeded("runtime/node.exe", node);
        ExtractIfNeeded("runtime/server.js", server);
        ExtractIfNeeded("runtime/dashboard.html", dashboard);
        return new RuntimePaths(root, node, server, dashboard);
    }

    private static void ExtractIfNeeded(string resourceName, string target)
    {
        if (File.Exists(target) && new FileInfo(target).Length > 0) return;
        var assembly = Assembly.GetExecutingAssembly();
        using var source = assembly.GetManifestResourceStream(resourceName)
            ?? throw new FileNotFoundException($"EXE 内缺少资源：{resourceName}");
        var temp = target + ".tmp";
        using (var output = File.Create(temp)) source.CopyTo(output);
        File.Move(temp, target, true);
    }
}
