using System.IO;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace TokenUsageCenter;

internal sealed class GatewaySupervisor : IDisposable
{
    private readonly string _projectRoot;
    private readonly EmbeddedRuntime.RuntimePaths _runtime;
    private readonly LocalApiClient _api;
    private Process? _node;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private DateTime _lastStart = DateTime.MinValue;

    public GatewaySupervisor(string projectRoot, EmbeddedRuntime.RuntimePaths runtime, LocalApiClient api)
    {
        _projectRoot = projectRoot;
        _runtime = runtime;
        _api = api;
    }

    public async Task<bool> EnsureReadyAsync(CancellationToken cancellationToken = default)
    {
        var existing = await _api.GetStatusAsync(cancellationToken);
        if (IsReady(existing)) return true;

        await _gate.WaitAsync(cancellationToken);
        try
        {
            existing = await _api.GetStatusAsync(cancellationToken);
            if (IsReady(existing)) return true;
            if (_node is { HasExited: false }) return await WaitReadyAsync(cancellationToken);
            if (existing is not null) return false;
            if ((DateTime.UtcNow - _lastStart).TotalSeconds < 5) return false;
            StartNode();
            var ready = await WaitReadyAsync(cancellationToken);
            if (!ready) StopOwnedNode();
            return ready;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> ReloadAsync(CancellationToken cancellationToken = default)
    {
        if (!await EnsureReadyAsync(cancellationToken)) return false;
        return await _api.ReloadAsync(cancellationToken);
    }

    public Task<bool> ShutdownAsync(CancellationToken cancellationToken = default) => _api.PostAsync("api/control/shutdown", cancellationToken);

    private void StartNode()
    {
        _node?.Dispose();
        var data = Path.Combine(_projectRoot, "data");
        var archive = Path.Combine(Directory.GetParent(_projectRoot)?.FullName ?? _projectRoot, "Token用量历史保险库.jsonl");
        // Prefer the project-root sources over the embedded runtime copies so code
        // edits take effect on the next gateway start without republishing the EXE.
        // The runtime copies are only a fallback (e.g. project folder moved/removed).
        var projectServerJs = Path.Combine(_projectRoot, "server.js");
        var projectDashboard = Path.Combine(_projectRoot, "dashboard.html");
        var serverJs = File.Exists(projectServerJs) ? projectServerJs : _runtime.ServerJs;
        var dashboardHtml = File.Exists(projectDashboard) ? projectDashboard : _runtime.DashboardHtml;
        AppLog.Write($"gateway start source: {(ReferenceEquals(serverJs, projectServerJs) ? "project-root" : "embedded-runtime")} ({serverJs})");
        var startInfo = new ProcessStartInfo
        {
            FileName = _runtime.NodeExe,
            WorkingDirectory = _runtime.Root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            Arguments = Quote(serverJs)
        };
        startInfo.Environment["TOKEN_USAGE_DATA_DIR"] = data;
        startInfo.Environment["TOKEN_USAGE_PROJECT_ROOT"] = _projectRoot;
        startInfo.Environment["TOKEN_USAGE_ARCHIVE_FILE"] = archive;
        startInfo.Environment["TOKEN_USAGE_DASHBOARD"] = dashboardHtml;
        _node = Process.Start(startInfo) ?? throw new InvalidOperationException("无法启动网关 Node 进程");
        _node.OutputDataReceived += (_, e) => { if (!string.IsNullOrEmpty(e.Data)) Debug.WriteLine(e.Data); };
        _node.ErrorDataReceived += (_, e) => { if (!string.IsNullOrEmpty(e.Data)) Debug.WriteLine(e.Data); };
        _node.BeginOutputReadLine();
        _node.BeginErrorReadLine();
        _lastStart = DateTime.UtcNow;
    }

    private void StopOwnedNode()
    {
        try
        {
            if (_node is { HasExited: false }) _node.Kill(true);
        }
        catch { }
        _node?.Dispose();
        _node = null;
    }

    private async Task<bool> WaitReadyAsync(CancellationToken cancellationToken)
    {
        for (var i = 0; i < 30; i++)
        {
            if (_node is { HasExited: true }) return false;
            if (IsReady(await _api.GetStatusAsync(cancellationToken))) return true;
            await Task.Delay(300, cancellationToken);
        }
        return false;
    }

    private static bool IsReady(JsonDocument? document)
    {
        if (document is null) return false;
        var root = document.RootElement;
        return root.TryGetProperty("phase", out var phase) && phase.GetString() == "ready";
    }

    private static string Quote(string value) => "\"" + value.Replace("\"", "\\\"") + "\"";

    public void Dispose()
    {
        _gate.Dispose();
        _node?.Dispose();
    }
}
