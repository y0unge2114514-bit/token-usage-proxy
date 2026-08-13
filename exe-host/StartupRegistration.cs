using Microsoft.Win32;

namespace TokenUsageCenter;

internal static class StartupRegistration
{
    private const string RunKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    private const string ValueName = "TokenUsageCenter";

    private const string ConfiguredName = "TokenUsageCenterConfigured";

    public static bool IsConfigured()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, false);
        return key?.GetValue(ConfiguredName) is string value && value == "1";
    }

    public static void EnsureDefaultEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, true)
            ?? Registry.CurrentUser.CreateSubKey(RunKey);
        var configured = key.GetValue(ConfiguredName) is string marker && marker == "1";
        var currentValue = key.GetValue(ValueName) as string;
        var currentExe = Environment.ProcessPath ?? string.Empty;
        var pointsToCurrent = !string.IsNullOrWhiteSpace(currentValue)
            && currentValue.Contains(currentExe, StringComparison.OrdinalIgnoreCase)
            && currentValue.Contains("--background", StringComparison.OrdinalIgnoreCase);
        if (!configured || (!string.IsNullOrWhiteSpace(currentValue) && !pointsToCurrent)) SetEnabled(true);
    }

    public static bool IsEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, false);
        return key?.GetValue(ValueName) is string value && value.Contains("--background", StringComparison.OrdinalIgnoreCase);
    }

    public static void SetEnabled(bool enabled)
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, true)
            ?? Registry.CurrentUser.CreateSubKey(RunKey);
        if (enabled)
        {
            var exe = Environment.ProcessPath ?? throw new InvalidOperationException("无法确定 EXE 路径");
            key.SetValue(ValueName, $"\"{exe}\" --background", RegistryValueKind.String);
        }
        else key.DeleteValue(ValueName, false);
        key.SetValue(ConfiguredName, "1", RegistryValueKind.String);
    }
}
