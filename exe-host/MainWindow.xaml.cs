using System.Windows;
using System.Windows.Input;
using MediaColor = System.Windows.Media.Color;
using MediaColorConverter = System.Windows.Media.ColorConverter;
using System.Windows.Threading;
using System.Text.Json;
using System.Collections.ObjectModel;

namespace TokenUsageCenter;

public partial class MainWindow : Window
{
    private readonly LocalApiClient _api;
    private readonly GatewaySupervisor _gateway;
    private readonly DispatcherTimer _timer = new() { Interval = TimeSpan.FromSeconds(3) };
    private AppSettings _settings;
    private IReadOnlyList<ProviderOption> _providerOptions = Array.Empty<ProviderOption>();
    private bool _closing;
    private bool _refreshing;

    internal MainWindow(LocalApiClient api, GatewaySupervisor gateway, bool startupEnabled)
    {
        InitializeComponent();
        _api = api;
        _gateway = gateway;
        _settings = AppSettings.Load();
        Width = _settings.WindowWidth;
        Height = 118;
        Topmost = _settings.AlwaysOnTop;
        Left = Math.Max(SystemParameters.WorkArea.Left + 12, SystemParameters.WorkArea.Right - Width - 24);
        Top = Math.Max(SystemParameters.WorkArea.Top + 12, SystemParameters.WorkArea.Bottom - Height - 24);
        PinButton.Content = Topmost ? "已置顶" : "置顶";
        ApplyDisplaySettings();
        _timer.Tick += async (_, _) => await RefreshAsync();
        _timer.Start();
        Closing += OnClosing;
    }

    public async Task RefreshAsync()
    {
        if (_refreshing) return;
        _refreshing = true;
        try
        {
            var status = await _api.GetStatusAsync();
            var stats = await _api.GetStatsAsync();
            var balances = await _api.GetBalancesAsync();
            var guard = await _api.GetGuardAsync();
            var ready = status?.RootElement.TryGetProperty("phase", out var phase) == true && phase.GetString() == "ready";

            StatusDot.Fill = Brush(ready ? "#72E3D0" : "#F7C873");
            StatusText.Text = ready ? "正常" : status is null ? "无法连接" : "未就绪";
            GenerationText.Text = status?.RootElement.TryGetProperty("generation", out var generation) == true ? $"GEN {generation.GetInt32()}" : "GEN —";

            if (stats is null) throw new InvalidOperationException(_api.LastError ?? "/api/stats 无响应");
            if (!stats.RootElement.TryGetProperty("all", out var all)) throw new InvalidOperationException("/api/stats 缺少 all 数据");
            RequestsText.Text = NumberText(all, "requests");
            TokensText.Text = CompactNumber(all, "totalTokens");
            CacheText.Text = PercentText(all, "cacheRate");

            _providerOptions = ReadProviderOptions(stats.RootElement);
            RenderProviderCards(stats.RootElement, balances?.RootElement);

            if (guard is not null && guard.RootElement.TryGetProperty("activeBlocks", out var blocks))
            {
                GuardText.Text = blocks.GetArrayLength() == 0 ? "正常" : $"阻断 {blocks.GetArrayLength()}";
                GuardText.Foreground = Brush(blocks.GetArrayLength() == 0 ? "#72E3D0" : "#FF7181");
            }
            if (balances is not null && balances.RootElement.TryGetProperty("generatedAt", out var at))
            {
                UpdatedText.Text = FormatTime(at.GetString());
            }
            ErrorText.Text = "";
            var requestSummary = NumberText(all, "requests");
            var tokenSummary = CompactNumber(all, "totalTokens");
            var cacheSummary = PercentText(all, "cacheRate");
            AppLog.Write($"refresh ok requests={requestSummary} totalTokens={tokenSummary} cacheRate={cacheSummary}");
        }
        catch (Exception ex)
        {
            ErrorText.Text = "数据读取失败";
            StatusText.Text = "数据异常";
            AppLog.Write("refresh failed: " + ex);
        }
        finally { _refreshing = false; }
    }

    private IReadOnlyList<ProviderOption> ReadProviderOptions(JsonElement stats)
    {
        if (!stats.TryGetProperty("providers", out var providers) || providers.ValueKind != JsonValueKind.Array)
            return Array.Empty<ProviderOption>();
        return providers.EnumerateArray()
            .Select(p => new ProviderOption(
                p.TryGetProperty("id", out var id) ? id.GetString() ?? "" : "",
                p.TryGetProperty("name", out var name) ? name.GetString() ?? "线路" : "线路"))
            .Where(p => !string.IsNullOrWhiteSpace(p.Id))
            .ToList();
    }

    private void RenderProviderCards(JsonElement stats, JsonElement? balances)
    {
        var balanceMap = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        if (balances is JsonElement balanceRoot && balanceRoot.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in items.EnumerateArray())
            {
                if (item.TryGetProperty("providerId", out var id) && id.GetString() is string providerId)
                    balanceMap[providerId] = item;
            }
        }

        var usageMap = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        if (stats.TryGetProperty("byProvider", out var byProvider) && byProvider.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in byProvider.EnumerateObject()) usageMap[property.Name] = property.Value;
        }

        var selectedProviders = _settings.ProviderSelectionConfigured
            ? new HashSet<string>(_settings.ProviderIds, StringComparer.OrdinalIgnoreCase)
            : new HashSet<string>(_providerOptions.Select(x => x.Id), StringComparer.OrdinalIgnoreCase);

        var cards = new ObservableCollection<ProviderCardView>();
        foreach (var provider in _providerOptions)
        {
            if (!selectedProviders.Contains(provider.Id)) continue;
            balanceMap.TryGetValue(provider.Id, out var balance);
            usageMap.TryGetValue(provider.Id, out var usage);
            cards.Add(new ProviderCardView
            {
                Name = provider.Name,
                Balance = FormatBalance(balance),
                Usage = FormatUsage(usage)
            });
        }
        ProviderCards.ItemsSource = cards;
    }

    public void OpenDisplaySettings()
    {
        var dialog = new DisplaySettingsWindow(_settings, _providerOptions) { Owner = this };
        if (dialog.ShowDialog() == true)
        {
            _settings = dialog.Result.Normalize();
            _settings.Save();
            ApplyDisplaySettings();
            _ = RefreshAsync();
        }
    }

    private void ApplyDisplaySettings()
    {
        Width = _settings.WindowWidth;
        Height = 118;
        Topmost = _settings.AlwaysOnTop;
        PinButton.Content = Topmost ? "已置顶" : "置顶";
        GatewayPanel.Visibility = _settings.ShowGateway ? Visibility.Visible : Visibility.Collapsed;
        RequestsPanel.Visibility = _settings.ShowRequests ? Visibility.Visible : Visibility.Collapsed;
        TokensPanel.Visibility = _settings.ShowTokens ? Visibility.Visible : Visibility.Collapsed;
        CachePanel.Visibility = _settings.ShowCache ? Visibility.Visible : Visibility.Collapsed;
        ProviderCardsPanel.Visibility = _settings.ShowProviders ? Visibility.Visible : Visibility.Collapsed;
        GuardPanel.Visibility = _settings.ShowGuard ? Visibility.Visible : Visibility.Collapsed;
        UpdatedPanel.Visibility = _settings.ShowUpdated ? Visibility.Visible : Visibility.Collapsed;
    }

    private static string FormatBalance(JsonElement item)
    {
        if (item.ValueKind == JsonValueKind.Undefined) return "余额 —";
        var amount = item.TryGetProperty("amount", out var amountValue) && amountValue.ValueKind == JsonValueKind.Number ? amountValue.GetDouble() : double.NaN;
        if (double.IsNaN(amount)) return "余额 —";
        var kind = item.TryGetProperty("kind", out var kindValue) ? kindValue.GetString() : "";
        var currency = item.TryGetProperty("currency", out var currencyValue) ? currencyValue.GetString() : "";
        if (kind == "money")
        {
            var symbol = currency?.ToUpperInvariant() switch { "CNY" => "¥", "USD" => "$", "EUR" => "€", _ => currency + " " };
            return $"{symbol}{amount:0.00}";
        }
        return $"额度 {amount:N0}";
    }

    private static string FormatUsage(JsonElement usage)
    {
        if (usage.ValueKind == JsonValueKind.Undefined) return "用量 —";
        var total = usage.TryGetProperty("totalTokens", out var totalValue) && totalValue.TryGetDouble(out var totalNumber) ? totalNumber : 0;
        var requests = usage.TryGetProperty("requests", out var requestValue) ? requestValue.ToString() : "—";
        var cache = usage.TryGetProperty("cacheRate", out var cacheValue) && cacheValue.ValueKind == JsonValueKind.Number ? $" · {cacheValue.GetDouble() * 100:0.0}% cache" : "";
        return $"{CompactNumber(total)} · {requests} 次{cache}";
    }

    private static System.Windows.Media.SolidColorBrush Brush(string color) =>
        new((MediaColor)MediaColorConverter.ConvertFromString(color));
    private static string NumberText(JsonElement obj, string name) => obj.TryGetProperty(name, out var p) ? p.ToString() : "—";
    private static string CompactNumber(JsonElement obj, string name) => obj.TryGetProperty(name, out var p) && p.TryGetDouble(out var n) ? CompactNumber(n) : "—";
    private static string CompactNumber(double n) => n >= 1_000_000 ? $"{n / 1_000_000:0.##}M" : n >= 1_000 ? $"{n / 1_000:0.##}K" : Math.Round(n).ToString("N0");
    private static string PercentText(JsonElement obj, string name) => obj.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number ? $"{p.GetDouble() * 100:0.0}%" : "—";
    private static string FormatTime(string? iso) => DateTime.TryParse(iso, out var dt) ? dt.ToLocalTime().ToString("HH:mm:ss") : "—";

    public void OpenDashboard() => System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("http://127.0.0.1:8787/") { UseShellExecute = true });
    public void ShowWindow()
    {
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        if (Left < SystemParameters.WorkArea.Left - Width || Left > SystemParameters.WorkArea.Right)
            Left = Math.Max(SystemParameters.WorkArea.Left + 12, SystemParameters.WorkArea.Right - Width - 24);
        if (Top < SystemParameters.WorkArea.Top - Height || Top > SystemParameters.WorkArea.Bottom)
            Top = Math.Max(SystemParameters.WorkArea.Top + 12, SystemParameters.WorkArea.Bottom - Height - 24);
        Activate();
        Topmost = true;
        Topmost = _settings.AlwaysOnTop;
    }
    public void ExitApplication() { _closing = true; Close(); }
    private void WindowDrag(object sender, MouseButtonEventArgs e) { if (e.LeftButton == MouseButtonState.Pressed) DragMove(); }
    private void ToggleTopmost(object sender, RoutedEventArgs e) { _settings.AlwaysOnTop = !_settings.AlwaysOnTop; _settings.Save(); ApplyDisplaySettings(); }
    private void OpenDashboardClick(object sender, RoutedEventArgs e) => OpenDashboard();
    private void OpenDisplaySettingsClick(object sender, RoutedEventArgs e) => OpenDisplaySettings();
    private void HideWindow(object sender, RoutedEventArgs e) => Hide();
    private async void ReloadGateway(object sender, RoutedEventArgs e) { await _gateway.ReloadAsync(); await Task.Delay(700); await RefreshAsync(); }
    private void OnClosing(object? sender, System.ComponentModel.CancelEventArgs e) { if (_closing) return; e.Cancel = true; Hide(); }
    protected override void OnClosed(EventArgs e) { _timer.Stop(); System.Windows.Application.Current.Shutdown(); base.OnClosed(e); }
}

public sealed class ProviderCardView
{
    public string Name { get; set; } = "线路";
    public string Balance { get; set; } = "余额 —";
    public string Usage { get; set; } = "用量 —";
}
