using System;
using System.Diagnostics;
using System.ComponentModel;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class CloseHost
{
    private sealed class Manager
    {
        public string Addr { get; set; }
        public string Token { get; set; }
    }

    private sealed class Status
    {
        public bool Active { get; set; }
        public bool Pending { get; set; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        int uiLevel;
        bool interactive = args.Length == 1 && int.TryParse(args[0], out uiLevel) && uiLevel >= 4;
        try
        {
            if (!HostRunning()) return 0;
            string state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Desklink", "manager.bin");
            var json = new JavaScriptSerializer();
            byte[] raw = ProtectedData.Unprotect(File.ReadAllBytes(state), null, DataProtectionScope.CurrentUser);
            Manager manager = json.Deserialize<Manager>(Encoding.UTF8.GetString(raw));
            var url = new Uri("http://" + manager.Addr + "/manager");
            if (url.Host != "127.0.0.1" || url.Port < 1024 || url.AbsolutePath != "/manager" ||
                url.UserInfo.Length != 0 || url.Query.Length != 0 || url.Fragment.Length != 0 ||
                manager.Token == null || manager.Token.Length != 43)
                return 1;
            Status status = json.Deserialize<Status>(Request(url, manager.Token, "status"));
            if ((status.Active || status.Pending) && (!interactive ||
                MessageBox.Show("현재 원격 연결을 종료하고 설치를 계속할까요?", "Desklink 설치 및 업데이트",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes))
                return 1;
            Request(url, manager.Token, "quit");
            for (int attempt = 0; attempt < 100; attempt++)
            {
                if (!HostRunning()) return 0;
                Thread.Sleep(100);
            }
        }
        catch
        {
            if (!HostRunning()) return 0;
        }
        if (interactive)
            MessageBox.Show("작업 표시줄의 Desklink 메뉴에서 호스트를 종료한 뒤 설치를 다시 실행하세요.",
                "Desklink 설치 및 업데이트", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    // This per-user MSI only owns the installation in LocalAppData.
    private static bool HostRunning()
    {
        string expected = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", "Desklink", "DesklinkHost.exe");
        using (var current = Process.GetCurrentProcess())
        using (var user = WindowsIdentity.GetCurrent())
        {
            foreach (var host in Process.GetProcessesByName("DesklinkHost"))
            using (host)
            {
                try
                {
                    if (host.SessionId != current.SessionId ||
                        !string.Equals(host.MainModule.FileName, expected, StringComparison.OrdinalIgnoreCase)) continue;
                    IntPtr token;
                    if (!OpenProcessToken(host.Handle, 8 /* TOKEN_QUERY */, out token)) continue;
                    try
                    {
                        using (var owner = new WindowsIdentity(token))
                            if (user.User.Equals(owner.User) && !host.HasExited) return true;
                    }
                    finally { CloseHandle(token); }
                }
                catch (InvalidOperationException) { }
                catch (Win32Exception) { }
            }
        }
        return false;
    }

    private static string Request(Uri url, string token, string action)
    {
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Method = "POST";
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = 4000;
        request.ReadWriteTimeout = 4000;
        request.ContentType = "application/json";
        request.Headers["Authorization"] = "Bearer " + token;
        request.Headers["Origin"] = url.GetLeftPart(UriPartial.Authority);
        byte[] data = Encoding.UTF8.GetBytes("{\"action\":\"" + action + "\"}");
        request.ContentLength = data.Length;
        using (var writer = request.GetRequestStream()) writer.Write(data, 0, data.Length);
        using (var response = request.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream())) return reader.ReadToEnd();
    }
}
