using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ThreadsDesktop
{
    internal static class Launcher
    {
        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length > 1 || (args.Length == 1 && args[0] != "--uninstall")) return 2;
            try
            {
                Process keepAlive = null, window = null;
                using (var gate = Desktop.Enter())
                {
                    try
                    {
                        if (Desktop.Registered() != Desktop.Launcher) return 7;
                        if (args.Length == 1) return Uninstall();
                        keepAlive = Desktop.Wsl("start");
                        var ready = keepAlive.StandardOutput.ReadLineAsync();
                        if (!ready.Wait(TimeSpan.FromSeconds(100)) || ready.Result != "READY")
                        {
                            keepAlive.StandardInput.Close();
                            int error = keepAlive.WaitForExit(2000) ? keepAlive.ExitCode : 8;
                            Desktop.Log("connection " + error);
                            Desktop.Failure(error);
                            return error == 0 ? 8 : error;
                        }
                        // WSL can take another moment to expose localhost to Windows.
                        for (int i = 0; i < 50; i++)
                        {
                            if (Reachable()) break;
                            Thread.Sleep(200);
                        }
                        var start = new ProcessStartInfo(Desktop.Client) {
                            WorkingDirectory = Path.GetDirectoryName(Desktop.Client), UseShellExecute = false
                        };
                        start.EnvironmentVariables["THREADS_DESKTOP_PORT"] = "4317";
                        start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
                        start.EnvironmentVariables.Remove("NODE_OPTIONS");
                        window = Process.Start(start);
                        Desktop.Log("window " + window.Id);
                    }
                    finally { gate.ReleaseMutex(); }
                }
                using (keepAlive)
                using (window)
                using (var check = new Mutex(false, @"Local\ThreadsWorkbenchUpdate"))
                {
                    bool owner;
                    try { owner = check.WaitOne(0); }
                    catch (AbandonedMutexException) { owner = true; }
                    if (!owner) return 0;
                    try
                    {
                        string update = null;
                        try { update = Updates.Check(Build.Version, Path.Combine(Desktop.Root, "updates")); }
                        catch (Exception e) { Desktop.Log("check " + e.GetType().Name); }
                        Desktop.Log(update == null ? "no-verified-update" : "update-ready");
                        window.WaitForExit();
                        if (update != null && Desktop.Registered() == Desktop.Launcher)
                            Apply(update);
                    }
                    finally { keepAlive.StandardInput.Close(); check.ReleaseMutex(); }
                }
                return 0;
            }
            catch (Exception e)
            {
                Desktop.Log("launcher " + e.GetType().Name);
                Desktop.Failure(20);
                return 20;
            }
        }

        static bool Reachable()
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:4317/api/desktop");
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            req.Timeout = 700;
            try { using (var response = (HttpWebResponse)req.GetResponse()) return response.StatusCode == HttpStatusCode.OK; }
            catch (WebException e) { if (e.Response != null) e.Response.Close(); return false; }
        }

        static void Apply(string path)
        {
            // Recheck the original digest while denying writes through process creation.
            string folder = Path.GetFileName(Path.GetDirectoryName(path));
            using (var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var sha = SHA256.Create())
            {
                string digest = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
                if (!folder.EndsWith("-" + digest, StringComparison.Ordinal)) return;
                using (var p = Process.Start(new ProcessStartInfo(path, "--update") {
                    WorkingDirectory = Path.GetDirectoryName(path), UseShellExecute = false
                })) { p.WaitForExit(); Desktop.Log("update-exit " + p.ExitCode); }
            }
        }

        static int Uninstall()
        {
            if (MessageBox.Show(Desktop.Local("移除 Threads 并恢复原服务？保留项目、会话和备份。请先关闭桌面窗口。",
                "Remove Threads and restore the prior service? Projects, conversations and backups will stay. Close desktop windows first."),
                "Threads", MessageBoxButtons.OKCancel) != DialogResult.OK) return 0;
            if (Process.GetProcessesByName("Threads").Length != 0) { Desktop.Failure(12); return 12; }
            int code = Desktop.Switch("uninstall");
            if (code != 0) { Desktop.Failure(code); return code; }
            foreach (string link in Desktop.Links)
                if (File.Exists(link)) Desktop.Shortcut(link, null, Desktop.Launcher);
            Registry.CurrentUser.DeleteSubKey(Desktop.Key);
            // Delete only the unpacked client, never project directories, WSL data or backups.
            string folder = Path.GetDirectoryName(Desktop.Client);
            if (Directory.Exists(folder)) Directory.Delete(folder, true);
            return 0;
        }
    }
}
