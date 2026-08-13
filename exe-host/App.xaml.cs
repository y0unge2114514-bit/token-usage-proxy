using System.IO;
using System.Threading;
using System.Windows;

namespace TokenUsageCenter;

public partial class App : System.Windows.Application
{
    private Mutex? _mutex;
    private MainWindow? _window;
    private TrayIcon? _tray;
    private GatewaySupervisor? _gateway;
    private EmbeddedRuntime.RuntimePaths? _runtime;

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        _mutex = new Mutex(true, "TokenUsageCenter.SingleInstance", out var created);
        if (!created)
        {
            System.Windows.Application.Current.Shutdown();
            return;
        }

        try
        {
            AppLog.Write($"startup args=[{string.Join(",", e.Args)}]");
            var projectRoot = ProjectLocator.FindProjectRoot(e.Args);
            _runtime = EmbeddedRuntime.Prepare();
            StartupRegistration.EnsureDefaultEnabled();
            var api = new LocalApiClient();
            _gateway = new GatewaySupervisor(projectRoot, _runtime, api);
            var background = e.Args.Any(a => string.Equals(a, "--background", StringComparison.OrdinalIgnoreCase));
            _window = new MainWindow(api, _gateway, background);
            _tray = new TrayIcon(_window, _gateway, projectRoot);

            _window.Closed += (_, _) => { };
            if (!background)
            {
                _window.ShowWindow();
            }

            await _gateway.EnsureReadyAsync();
            await _window.RefreshAsync();
            if (!background)
            {
                _ = _window.Dispatcher.BeginInvoke(
                    System.Windows.Threading.DispatcherPriority.ApplicationIdle,
                    new Action(_window.ShowWindow));
            }
        }
        catch (Exception ex)
        {
            AppLog.Write("startup failed: " + ex);
            System.Windows.MessageBox.Show($"Token 用量中心启动失败：\n{ex.Message}", "Token Usage Center", System.Windows.MessageBoxButton.OK, System.Windows.MessageBoxImage.Error);
            System.Windows.Application.Current.Shutdown(2);
        }
    }

    protected override void OnExit(ExitEventArgs e)
    {
        _tray?.Dispose();
        _gateway?.Dispose();
        _mutex?.ReleaseMutex();
        _mutex?.Dispose();
        base.OnExit(e);
    }
}

internal static class ProjectLocator
{
    public static string FindProjectRoot(string[] args)
    {
        var explicitRoot = GetArgument(args, "--project-root")
            ?? Environment.GetEnvironmentVariable("TOKEN_USAGE_PROJECT_ROOT");
        if (!string.IsNullOrWhiteSpace(explicitRoot))
        {
            var full = Path.GetFullPath(explicitRoot);
            if (IsProjectRoot(full)) return full;
            throw new InvalidOperationException($"指定的项目目录无效：{full}");
        }

        var current = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; current != null && i < 10; i++, current = current.Parent)
        {
            if (IsProjectRoot(current.FullName)) return current.FullName;
        }

        throw new InvalidOperationException(
            "找不到 token-usage-proxy 项目目录。请把 EXE 放在项目目录或使用 --project-root 指定路径。");
    }

    private static bool IsProjectRoot(string path) =>
        File.Exists(Path.Combine(path, "server.js")) && Directory.Exists(Path.Combine(path, "data"));

    private static string? GetArgument(string[] args, string name)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        }
        return null;
    }
}
