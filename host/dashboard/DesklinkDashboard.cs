using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace Desklink
{
    internal sealed class DashboardCommand
    {
        public string Address { get; set; }
        public string Token { get; set; }
        public string StateDir { get; set; }
        public bool Settings { get; set; }
    }

    internal sealed class DashboardMessage
    {
        public string Kind { get; set; }
        public string Value { get; set; }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            var json = new JavaScriptSerializer();
            DashboardCommand launch;
            try
            {
                launch = json.Deserialize<DashboardCommand>(Console.ReadLine() ?? "");
            }
            catch (ArgumentException)
            {
                return;
            }
            Uri origin;
            if (launch == null || !Uri.TryCreate("http://" + launch.Address + "/", UriKind.Absolute, out origin) ||
                (origin.Host != "127.0.0.1" && origin.Host != "[::1]") || origin.AbsolutePath != "/" ||
                origin.Query.Length != 0 || origin.Fragment.Length != 0 || origin.UserInfo.Length != 0 ||
                !Regex.IsMatch(launch.Token ?? "", @"\A[A-Za-z0-9_-]{43}\z"))
                return;

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var dashboard = new DashboardWindow(origin, launch, json))
                Application.Run(dashboard);
        }
    }

    internal sealed class DashboardWindow : Form
    {
        private const int ImmersiveDarkMode = 20;
        private readonly Color dark = Color.FromArgb(27, 28, 32);
        private static readonly Size DefaultWindow = new Size(860, 540);
        private readonly Uri origin;
        private readonly DashboardCommand launch;
        private readonly JavaScriptSerializer json;
        private readonly WebView2 view;
        private readonly Label status;
        private readonly Icon appIcon;
        private string theme = "system";
        private bool settingsPending;
        private bool activePage;
        private bool parentClosed;

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr icon);

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr window);

        internal DashboardWindow(Uri origin, DashboardCommand launch, JavaScriptSerializer json)
        {
            this.origin = origin;
            this.launch = launch;
            this.json = json;
            Text = "Desklink - Windows 호스트";
            BackgroundImageLayout = ImageLayout.None;
            BackColor = dark;
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Dpi;
            Size = DefaultWindow;
            MinimumSize = new Size(440, 420);
            appIcon = CreateIcon();
            Icon = appIcon;
            status = new Label {
                Text = "Desklink 대시보드를 여는 중입니다.",
                Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.MiddleCenter,
                Font = new Font("Segoe UI", 12),
                ForeColor = Color.FromArgb(241, 245, 249)
            };
            view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = dark, Visible = false };
            Controls.Add(view);
            Controls.Add(status);
            FormClosing += OnClosing;
            SystemEvents.UserPreferenceChanged += OnPreferenceChanged;
            Shown += OnShown;
        }

        protected override void OnLoad(EventArgs args)
        {
            base.OnLoad(args);
            var scale = Math.Max(96, (int)GetDpiForWindow(Handle)) / 96.0;
            var workArea = Screen.FromHandle(Handle).WorkingArea;
            Size = new Size(Math.Min((int)(DefaultWindow.Width * scale), workArea.Width * 9 / 10),
                Math.Min((int)(DefaultWindow.Height * scale), workArea.Height * 9 / 10));
            CenterToScreen();
        }

        private async void OnShown(object sender, EventArgs args)
        {
            Shown -= OnShown;
            ApplyTheme();
            var commands = new Thread(ReadCommands) { IsBackground = true, Name = "Desklink dashboard commands" };
            commands.Start();
            try
            {
                // WebView2's browser subprocess needs a user-writable data directory.
                // Keep the privileged bearer in this process, outside browser storage.
                var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Desklink", "DashboardWebView");
                var environment = await CoreWebView2Environment.CreateAsync(null, folder);
                var options = environment.CreateCoreWebView2ControllerOptions();
                options.IsInPrivateModeEnabled = true;
                await view.EnsureCoreWebView2Async(environment, options);
                if (parentClosed) return;
                var core = view.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = false;
                core.NavigationStarting += OnNavigationStarting;
                core.NavigationCompleted += OnNavigationCompleted;
                core.WebMessageReceived += OnWebMessage;
                core.NewWindowRequested += OnNewWindow;
                core.PermissionRequested += (source, eventArgs) => eventArgs.State = CoreWebView2PermissionState.Deny;
                core.DownloadStarting += (source, eventArgs) => eventArgs.Cancel = true;
                core.ProcessFailed += (source, eventArgs) => {
                    if (eventArgs.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                        eventArgs.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                    {
                        // The host owns the session and can recreate this UI with a fresh WebView.
                        Environment.ExitCode = 74;
                        parentClosed = true;
                        Close();
                    }
                };
                var manager = new Uri(origin, "/manager").AbsoluteUri;
                var session = Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N").Substring(0, 11);
                core.AddWebResourceRequestedFilter(manager, CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += (source, request) => {
                    var r = request.Request;
                    if (r.Method == "POST" && r.Uri == manager && r.Headers.Contains("Authorization") &&
                        r.Headers.GetHeader("Authorization") == "Bearer " + session &&
                        r.Headers.Contains("Origin") && r.Headers.GetHeader("Origin") == origin.GetLeftPart(UriPartial.Authority))
                        r.Headers.SetHeader("Authorization", "Bearer " + launch.Token);
                };
                core.Navigate(origin.AbsoluteUri + "#manage=" + session +
                    (launch.Settings || settingsPending ? "&panel=settings" : ""));
            }
            catch (WebView2RuntimeNotFoundException)
            {
                ShowError("대시보드를 표시하려면 Microsoft WebView2 Runtime이 필요합니다.");
            }
            catch (Exception error)
            {
                if (!parentClosed) ShowError("Desklink 대시보드를 시작할 수 없습니다. 오류 " + error.HResult.ToString("X8"));
            }
        }

        private void ShowError(string text)
        {
            activePage = false;
            view.Visible = false;
            status.Text = text;
            status.Visible = true;
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs args)
        {
            Uri target;
            if (Uri.TryCreate(args.Uri, UriKind.Absolute, out target) && IsDashboard(target)) return;
            args.Cancel = true;
            if (args.IsUserInitiated) OpenAccountLink(args.Uri);
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs args)
        {
            if (!args.IsSuccess)
            {
                if (args.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                    ShowError("로컬 Desklink 호스트에 연결할 수 없습니다.");
                return;
            }
            activePage = true;
            status.Visible = false;
            view.Visible = true;
            if (settingsPending) SendSettings();
        }

        private void OnNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs args)
        {
            args.Handled = true;
            if (args.IsUserInitiated) OpenAccountLink(args.Uri);
        }

        private bool IsDashboard(Uri uri)
        {
            return uri.Scheme == origin.Scheme && uri.Host == origin.Host && uri.Port == origin.Port &&
                uri.UserInfo.Length == 0 && uri.AbsolutePath == "/" && uri.Query.Length == 0;
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            Uri source;
            if (!Uri.TryCreate(args.Source, UriKind.Absolute, out source) || !IsDashboard(source)) return;
            DashboardMessage message;
            try { message = json.Deserialize<DashboardMessage>(args.WebMessageAsJson); }
            catch (ArgumentException) { return; }
            catch (InvalidOperationException) { return; }
            if (message == null) return;
            if (message.Kind == "account") OpenAccountLink(message.Value);
            if (message.Kind == "theme" && (message.Value == "dark" || message.Value == "light" || message.Value == "system"))
            {
                theme = message.Value;
                ApplyTheme();
            }
        }

        private void OpenAccountLink(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != Uri.UriSchemeHttps ||
                !uri.IsDefaultPort || uri.UserInfo.Length != 0 || uri.Query.Length != 0) return;
            var desk = uri.Host == "desk.junhyuk.site" && uri.AbsolutePath == "/";
            var word = uri.Host == "word.junhyuk.site" && uri.AbsolutePath == "/desklink/";
            if (!desk && !word) return;
            if (uri.Fragment.Length != 0 && !Regex.IsMatch(uri.Fragment, @"\A#link=[a-f0-9]{64}&name=[^&]+\z"))
                return;
            try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
            catch (System.ComponentModel.Win32Exception) {
                MessageBox.Show(this, "기본 브라우저에서 계정 페이지를 열 수 없습니다.", "Desklink");
            }
        }

        private void ReadCommands()
        {
            try
            {
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    if (line == "home" || line == "settings")
                    {
                        var settings = line == "settings";
                        Publish(() => ShowDashboard(settings));
                    }
                }
            }
            finally
            {
                Publish(() => { parentClosed = true; Close(); });
            }
        }

        private void Publish(Action action)
        {
            if (IsDisposed || !IsHandleCreated) return;
            try { BeginInvoke(action); }
            catch (InvalidOperationException) {}
        }

        private void ShowDashboard(bool settings)
        {
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            if (settings)
            {
                settingsPending = true;
                if (activePage) SendSettings();
            }
        }

        private void SendSettings()
        {
            view.CoreWebView2.PostWebMessageAsJson("{\"kind\":\"settings\"}");
            settingsPending = false;
        }

        private void OnClosing(object sender, FormClosingEventArgs args)
        {
            if (parentClosed || args.CloseReason != CloseReason.UserClosing) return;
            args.Cancel = true;
            Hide();
        }

        private void OnPreferenceChanged(object sender, UserPreferenceChangedEventArgs args)
        {
            if (theme == "system") Publish(ApplyTheme);
        }

        private void ApplyTheme()
        {
            var light = theme == "light" || (theme == "system" &&
                Convert.ToInt32(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                    "AppsUseLightTheme", 1) ?? 1, CultureInfo.InvariantCulture) == 1);
            int enabled = light ? 0 : 1;
            DwmSetWindowAttribute(Handle, ImmersiveDarkMode, ref enabled, sizeof(int));
            BackColor = light ? Color.FromArgb(245, 245, 247) : dark;
            status.ForeColor = light ? Color.FromArgb(27, 29, 37) : Color.FromArgb(245, 245, 247);
            view.DefaultBackgroundColor = BackColor;
        }

        private static Icon CreateIcon()
        {
            using (var pixels = new Bitmap(36, 36))
            using (var graphics = Graphics.FromImage(pixels))
            using (var shape = new GraphicsPath())
            using (var blue = new SolidBrush(Color.FromArgb(38, 121, 237)))
            using (var white = new Pen(Color.White, 1.8f))
            {
                graphics.SmoothingMode = SmoothingMode.AntiAlias;
                shape.AddArc(0, 0, 20, 20, 180, 90);
                shape.AddArc(16, 0, 20, 20, 270, 90);
                shape.AddArc(16, 16, 20, 20, 0, 90);
                shape.AddArc(0, 16, 20, 20, 90, 90);
                shape.CloseFigure();
                graphics.FillPath(blue, shape);
                graphics.DrawRectangle(white, 8, 11, 20, 13);
                graphics.DrawLine(white, 18, 24, 18, 28);
                graphics.DrawLine(white, 14, 28, 22, 28);
                var handle = pixels.GetHicon();
                try { using (var icon = Icon.FromHandle(handle)) return (Icon)icon.Clone(); }
                finally { DestroyIcon(handle); }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                SystemEvents.UserPreferenceChanged -= OnPreferenceChanged;
                appIcon.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
