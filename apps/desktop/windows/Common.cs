using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ThreadsDesktop
{
    internal static class Desktop
    {
        internal const string Key = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\ThreadsWorkbench";
        internal static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Threads");
        internal static readonly string Folder = Path.Combine(Root, "versions", Build.Id);
        internal static readonly string Launcher = Path.Combine(Folder, "ThreadsStart.exe");
        internal static readonly string Client = Path.Combine(Folder, "Threads-win32-x64", "Threads.exe");
        internal static readonly string[] Links = {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Threads.lnk"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Threads.lnk")
        };

        internal static string Local(string zh, string en)
        {
            return CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh" ? zh : en;
        }

        internal static void Log(string stage)
        {
            // Only fixed diagnostic codes. Never pipe service output or account data to a log.
            try { File.AppendAllText(Path.Combine(Root, "setup.log"), DateTime.UtcNow.ToString("s") + "Z " + Build.Id + " " + stage + Environment.NewLine); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        internal static Mutex Enter()
        {
            var gate = new Mutex(false, @"Local\ThreadsWorkbenchSetup");
            try { if (!gate.WaitOne(TimeSpan.FromMinutes(4))) throw new TimeoutException(); }
            catch (AbandonedMutexException) { }
            return gate;
        }

        internal static Process Wsl(string action)
        {
            var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "wsl.exe"),
                "--distribution Ubuntu --cd \"" + Folder + "\" --exec /bin/bash ./workbench.sh " + action + " " + Build.Id + " " + Build.Linux)
            {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Folder,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            var process = Process.Start(start);
            process.ErrorDataReceived += delegate { };
            process.BeginErrorReadLine();
            return process;
        }

        internal static int Switch(string action)
        {
            using (var process = Wsl(action))
            {
                process.StandardInput.Close();
                string result = process.StandardOutput.ReadToEnd();
                process.WaitForExit();
                int code = process.ExitCode;
                if (code == 0 && !result.TrimEnd().EndsWith("OK", StringComparison.Ordinal)) code = 16;
                Log(action + " " + code);
                return code;
            }
        }

        internal static string Registered()
        {
            using (var key = Registry.CurrentUser.OpenSubKey(Key))
                return key == null ? null : key.GetValue("ThreadsLauncher") as string;
        }

        internal static void Register(string launcher, string version)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(Key))
            {
                key.SetValue("DisplayName", "Threads");
                key.SetValue("DisplayVersion", version);
                key.SetValue("Publisher", "Threads contributors");
                key.SetValue("InstallLocation", Root);
                key.SetValue("ThreadsLauncher", launcher);
                key.SetValue("DisplayIcon", launcher);
                key.SetValue("UninstallString", "\"" + launcher + "\" --uninstall");
                key.SetValue("NoModify", 1);
                key.SetValue("NoRepair", 1);
            }
        }

        internal static void Shortcut(string path, string target, string previous)
        {
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic shortcut = shell.CreateShortcut(path);
            if (File.Exists(path) && !String.Equals((string)shortcut.TargetPath, previous, StringComparison.OrdinalIgnoreCase))
                throw new IOException("Shortcut conflict");
            if (target == null) { if (File.Exists(path)) File.Delete(path); return; }
            shortcut.TargetPath = target;
            shortcut.WorkingDirectory = Path.GetDirectoryName(target);
            shortcut.Arguments = "";
            shortcut.IconLocation = target + ",0";
            shortcut.Description = "Threads";
            shortcut.Save();
        }

        internal static void Failure(int code)
        {
            string reason = code == 12
                ? Local("还有任务或消息等待处理。请稍后重试。", "Work is still pending. Please try again later.")
                : Local("请检查 WSL Ubuntu、systemd、可用磁盘和 4317 端口。", "Check WSL Ubuntu, systemd, available storage and port 4317.");
            MessageBox.Show(reason + "\nThreads · " + code + "\n" + Path.Combine(Root, "setup.log"), "Threads", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }
}
