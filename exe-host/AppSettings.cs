using System.IO;
using System.Text.Json;

namespace TokenUsageCenter;

public sealed class AppSettings
{
    public bool ShowGateway { get; set; } = true;
    public bool ShowRequests { get; set; } = true;
    public bool ShowTokens { get; set; } = true;
    public bool ShowCache { get; set; } = true;
    public bool ShowProviders { get; set; } = true;
    public bool ShowCanyue { get; set; } = true;
    public bool ShowGuard { get; set; } = true;
    public bool ShowUpdated { get; set; } = true;
    public bool ProviderSelectionConfigured { get; set; }
    public List<string> ProviderIds { get; set; } = new();
    public bool AlwaysOnTop { get; set; } = true;
    public double WindowWidth { get; set; } = 760;

    private static string FilePath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "TokenUsageCenter", "AppSettings.json");

    public static AppSettings Load()
    {
        try
        {
            if (File.Exists(FilePath))
            {
                var json = File.ReadAllText(FilePath);
                var value = JsonSerializer.Deserialize<AppSettings>(json);
                if (value is not null)
                {
                    var migrated = value.MigrateLegacyProviderSelection(json);
                    value.Normalize();
                    if (migrated) value.Save();
                    return value;
                }
            }
        }
        catch (Exception ex) { AppLog.Write("settings load failed: " + ex.Message); }
        return new AppSettings();
    }

    private bool MigrateLegacyProviderSelection(string json)
    {
        if (ProviderSelectionConfigured && ProviderIds.Count > 0) return false;
        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            var balance = ReadProviderArray(root, "BalanceProviderIds");
            var usage = ReadProviderArray(root, "UsageProviderIds");
            if (balance.Count == 0 && usage.Count == 0) return false;

            // 旧版有两组选择。迁移为整卡选择时取交集，避免“只隐藏余额但卡片仍留下”的旧语义。
            ProviderIds = balance.Count > 0 && usage.Count > 0
                ? balance.Intersect(usage, StringComparer.OrdinalIgnoreCase).ToList()
                : balance.Concat(usage).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            ProviderSelectionConfigured = true;
            return true;
        }
        catch (Exception ex)
        {
            AppLog.Write("legacy provider settings migration failed: " + ex.Message);
            return false;
        }
    }

    private static List<string> ReadProviderArray(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.Array)
            return new List<string>();
        return value.EnumerateArray()
            .Where(x => x.ValueKind == JsonValueKind.String)
            .Select(x => x.GetString() ?? "")
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public AppSettings Clone() => new()
    {
        ShowGateway = ShowGateway,
        ShowRequests = ShowRequests,
        ShowTokens = ShowTokens,
        ShowCache = ShowCache,
        ShowProviders = ShowProviders,
        ShowCanyue = ShowCanyue,
        ShowGuard = ShowGuard,
        ShowUpdated = ShowUpdated,
        ProviderSelectionConfigured = ProviderSelectionConfigured,
        ProviderIds = ProviderIds.ToList(),
        AlwaysOnTop = AlwaysOnTop,
        WindowWidth = WindowWidth
    };

    public AppSettings Normalize()
    {
        WindowWidth = Math.Clamp(WindowWidth, 540, 1000);
        ProviderIds = ProviderIds.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        return this;
    }

    public void Save()
    {
        try
        {
            var directory = Path.GetDirectoryName(FilePath)!;
            Directory.CreateDirectory(directory);
            var temp = FilePath + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(this.Normalize(), new JsonSerializerOptions { WriteIndented = true }));
            File.Move(temp, FilePath, true);
        }
        catch (Exception ex) { AppLog.Write("settings save failed: " + ex.Message); }
    }
}

internal static class AppLog
{
    private static readonly object Gate = new();
    private static string FilePath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "TokenUsageCenter", "app.log");

    public static void Write(string message)
    {
        try
        {
            lock (Gate)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
                File.AppendAllText(FilePath, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {message}\n");
            }
        }
        catch { }
    }
}
