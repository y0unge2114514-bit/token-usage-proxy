using System.Windows;
using System.Windows.Controls;

namespace TokenUsageCenter;

public partial class DisplaySettingsWindow : Window
{
    private readonly AppSettings _settings;
    private readonly IReadOnlyList<ProviderOption> _providers;
    public AppSettings Result { get; private set; }

    public DisplaySettingsWindow(AppSettings settings, IReadOnlyList<ProviderOption>? providers = null)
    {
        InitializeComponent();
        _settings = settings.Clone();
        Result = _settings.Clone();
        _providers = providers ?? Array.Empty<ProviderOption>();
        GatewayCheck.IsChecked = _settings.ShowGateway;
        RequestsCheck.IsChecked = _settings.ShowRequests;
        TokensCheck.IsChecked = _settings.ShowTokens;
        CacheCheck.IsChecked = _settings.ShowCache;
        ProvidersCheck.IsChecked = _settings.ShowProviders;
        GuardCheck.IsChecked = _settings.ShowGuard;
        UpdatedCheck.IsChecked = _settings.ShowUpdated;
        TopmostCheck.IsChecked = _settings.AlwaysOnTop;
        WidthSlider.Value = _settings.WindowWidth;
        WidthSlider.ValueChanged += (_, _) => WidthText.Text = $"{Math.Round(WidthSlider.Value)} px";
        WidthText.Text = $"{Math.Round(WidthSlider.Value)} px";
        BuildProviderChoices();
    }

    private void BuildProviderChoices()
    {
        ProvidersList.Items.Clear();
        var selected = _settings.ProviderSelectionConfigured
            ? _settings.ProviderIds
            : _providers.Select(x => x.Id).ToList();
        foreach (var provider in _providers)
        {
            ProvidersList.Items.Add(new System.Windows.Controls.CheckBox
            {
                Content = provider.Name,
                Tag = provider.Id,
                Margin = new Thickness(0, 2, 0, 2),
                IsChecked = selected.Contains(provider.Id, StringComparer.OrdinalIgnoreCase)
            });
        }
    }

    private static List<string> ReadChoices(ItemsControl host) => host.Items.OfType<System.Windows.Controls.CheckBox>()
        .Where(x => x.IsChecked == true && x.Tag is string)
        .Select(x => (string)x.Tag).ToList();

    private void ApplyClick(object sender, RoutedEventArgs e)
    {
        Result.ShowGateway = GatewayCheck.IsChecked == true;
        Result.ShowRequests = RequestsCheck.IsChecked == true;
        Result.ShowTokens = TokensCheck.IsChecked == true;
        Result.ShowCache = CacheCheck.IsChecked == true;
        Result.ShowProviders = ProvidersCheck.IsChecked == true;
        Result.ShowGuard = GuardCheck.IsChecked == true;
        Result.ShowUpdated = UpdatedCheck.IsChecked == true;
        Result.AlwaysOnTop = TopmostCheck.IsChecked == true;
        Result.WindowWidth = WidthSlider.Value;
        Result.ProviderSelectionConfigured = true;
        Result.ProviderIds = ReadChoices(ProvidersList);
        DialogResult = true;
        Close();
    }

    private void CancelClick(object sender, RoutedEventArgs e)
    {
        DialogResult = false;
        Close();
    }
}

public sealed record ProviderOption(string Id, string Name);
