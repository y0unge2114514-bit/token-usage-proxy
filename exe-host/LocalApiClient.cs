using System.Net.Http;
using System.Text.Json;

namespace TokenUsageCenter;

internal sealed class LocalApiClient
{
    private readonly HttpClient _http = new() { BaseAddress = new Uri("http://127.0.0.1:8787/"), Timeout = TimeSpan.FromSeconds(4) };
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public string? LastError { get; private set; }

    public async Task<JsonDocument?> GetAsync(string path, CancellationToken cancellationToken = default)
    {
        try
        {
            LastError = null;
            using var request = new HttpRequestMessage(HttpMethod.Get, path);
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                LastError = $"{path} HTTP {(int)response.StatusCode}";
                return null;
            }
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            return await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
        }
        catch (Exception ex)
        {
            LastError = $"{path}: {ex.Message}";
            AppLog.Write(LastError);
            return null;
        }
    }

    public async Task<bool> PostAsync(string path, CancellationToken cancellationToken = default)
    {
        try
        {
            using var response = await _http.PostAsync(path, null, cancellationToken);
            return response.IsSuccessStatusCode;
        }
        catch { return false; }
    }

    public Task<JsonDocument?> GetStatusAsync(CancellationToken cancellationToken = default) => GetAsync("api/control/status", cancellationToken);
    public Task<JsonDocument?> GetStatsAsync(CancellationToken cancellationToken = default) => GetAsync("api/stats", cancellationToken);
    public Task<JsonDocument?> GetBalancesAsync(CancellationToken cancellationToken = default) => GetAsync("api/balances", cancellationToken);
    public Task<JsonDocument?> GetGuardAsync(CancellationToken cancellationToken = default) => GetAsync("api/token-guard", cancellationToken);
    public Task<bool> ReloadAsync(CancellationToken cancellationToken = default) => PostAsync("api/control/restart", cancellationToken);
}
