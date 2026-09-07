using System.IO;
using System.Drawing;
using System.Windows;
using Forms = System.Windows.Forms;

namespace TokenUsageCenter;

    internal sealed class TrayIcon : IDisposable
{
    private readonly Forms.NotifyIcon _icon;
    private readonly MainWindow _window;
    private readonly GatewaySupervisor _gateway;

    public TrayIcon(MainWindow window, GatewaySupervisor gateway, string projectRoot)
    {
        _window = window;
        _gateway = gateway;
        _icon = new Forms.NotifyIcon
        {
            Icon = SystemIcons.Application,
            Text = "Token Usage Center",
            Visible = true,
            ContextMenuStrip = BuildMenu(projectRoot)
        };
        _icon.DoubleClick += (_, _) => ShowWindow();
    }

    private Forms.ContextMenuStrip BuildMenu(string projectRoot)
    {
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("打开监控窗", null, (_, _) => ShowWindow());
        menu.Items.Add("显示设置", null, (_, _) => _window.OpenDisplaySettings());
        menu.Items.Add("打开完整仪表盘", null, (_, _) => _window.OpenDashboard());
        menu.Items.Add("同步配置（局域网）", null, (_, _) => System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("http://127.0.0.1:8787/#sync") { UseShellExecute = true }));
        menu.Items.Add("平滑重载网关", null, async (_, _) => await _gateway.ReloadAsync());
        menu.Items.Add("完全关闭网关", null, async (_, _) => { if (System.Windows.MessageBox.Show("确定完全关闭本机网关？", "Token Usage Center", MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes) await _gateway.ShutdownAsync(); });
        menu.Items.Add(new Forms.ToolStripSeparator());
        var startup = new Forms.ToolStripMenuItem("开机自启") { Checked = StartupRegistration.IsEnabled() };
        startup.Click += (_, _) =>
        {
            StartupRegistration.SetEnabled(!startup.Checked);
            startup.Checked = StartupRegistration.IsEnabled();
        };
        menu.Items.Add(startup);
        menu.Items.Add("打开数据目录", null, (_, _) => System.Diagnostics.Process.Start("explorer.exe", projectRoot));
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出启动器", null, (_, _) => _window.ExitApplication());
        return menu;
    }

    private void ShowWindow()
    {
        _window.Show();
        _window.WindowState = WindowState.Normal;
        _window.Activate();
    }

    public void Dispose()
    {
        _icon.Visible = false;
        _icon.Dispose();
    }
}
