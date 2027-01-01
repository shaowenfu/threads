using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ThreadsDesktop
{
    internal static class Setup
    {
        static readonly Dictionary<string, string> Payload = new Dictionary<string, string> {
            { "windows.zip", Build.Windows }, { "linux.tar.gz", Build.Linux },
            { "ThreadsStart.exe", Embedded.Launcher }, { "workbench.sh", Build.Script }, { "migrate.mjs", Build.Migration }
        };

        static string Hash(Stream content)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(content)).Replace("-", "").ToLowerInvariant();
        }

        static void Verify()
        {
            foreach (var item in Payload)
                using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(item.Key))
                    if (stream == null || Hash(stream) != item.Value) throw new InvalidDataException();
        }

        static string Extract()
        {
            var parent = Directory.CreateDirectory(Path.GetDirectoryName(Desktop.Folder));
            if ((parent.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
            string stage = Path.Combine(parent.FullName, ".install-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(stage);
            try
            {
                foreach (var item in Payload)
                {
                    string path = Path.Combine(stage, item.Key);
                    using (var data = Assembly.GetExecutingAssembly().GetManifestResourceStream(item.Key))
                    using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
                    {
                        data.CopyTo(file);
                        file.Position = 0;
                        if (Hash(file) != item.Value) throw new InvalidDataException();
                    }
                }
                string zip = Path.Combine(stage, "windows.zip");
                ZipFile.ExtractToDirectory(zip, stage);
                File.Delete(zip);
                if (!File.Exists(Path.Combine(stage, "Threads-win32-x64", "Threads.exe"))) throw new InvalidDataException();
                // Keep the original directory until both the shortcuts and WSL
                // service have switched. Refuse to replace an unrelated folder.
                string saved = null;
                if (Directory.Exists(Desktop.Folder))
                {
                    if (!File.Exists(Desktop.Launcher) ||
                        (File.GetAttributes(Desktop.Folder) & FileAttributes.ReparsePoint) != 0) throw new IOException();
                    saved = stage + ".previous";
                    Directory.Move(Desktop.Folder, saved);
                }
                try { Directory.Move(stage, Desktop.Folder); }
                catch
                {
                    if (saved != null) Directory.Move(saved, Desktop.Folder);
                    throw;
                }
                return saved;
            }
            finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
        }

        static int Install(bool update)
        {
            string previous = Desktop.Registered();
            string oldVersion = null;
            if (previous != null)
            {
                using (var key = Registry.CurrentUser.OpenSubKey(Desktop.Key)) oldVersion = (string)key.GetValue("DisplayVersion");
                int order = new Version(Build.Version).CompareTo(new Version(oldVersion));
                if (order < 0 || (update && order == 0)) return 22;
            }
            else if (update) return 22;
            if (Process.GetProcessesByName("Threads").Length != 0) return 12;
            string saved = Extract();
            var edited = new List<string>();
            bool complete = false;
            try
            {
                foreach (string link in Desktop.Links)
                {
                    Desktop.Shortcut(link, Desktop.Launcher, previous);
                    edited.Add(link);
                }
                Desktop.Register(Desktop.Launcher, Build.Version);
                int code = Desktop.Switch(update ? "update" : "install");
                complete = code == 0;
                return code;
            }
            finally
            {
                if (!complete)
                {
                    string rejected = Desktop.Folder + ".failed-" + Guid.NewGuid().ToString("N");
                    Directory.Move(Desktop.Folder, rejected);
                    if (saved != null) Directory.Move(saved, Desktop.Folder);
                    if (previous != null) Desktop.Register(previous, oldVersion);
                    else Registry.CurrentUser.DeleteSubKey(Desktop.Key, false);
                    foreach (string link in edited) Desktop.Shortcut(link, previous, Desktop.Launcher);
                    Cleanup(rejected);
                }
                else
                {
                    if (saved != null) Cleanup(saved);
                    try { File.Delete(Path.Combine(Desktop.Folder, "linux.tar.gz")); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
        }

        static void Cleanup(string folder)
        {
            try { Directory.Delete(folder, true); }
            catch (IOException) { Desktop.Log("cleanup deferred"); }
            catch (UnauthorizedAccessException) { Desktop.Log("cleanup deferred"); }
        }

        [STAThread]
        static int Main(string[] args)
        {
            bool interactive = args.Length == 0;
            if (args.Length > 1 || (!interactive && args[0] != "--install" && args[0] != "--update" && args[0] != "--verify-only")) return 2;
            bool verify = !interactive && args[0] == "--verify-only";
            try
            {
                if (verify) { Verify(); return 0; }
                if (interactive && MessageBox.Show(Desktop.Local(
                    "安装 Threads " + Build.Version + "？将备份并重启 WSL Ubuntu 中的工作台，保留项目和对话。可能需要重新登录。桌面版将在退出后自动安装已验证的正式更新。",
                    "Install Threads " + Build.Version + "? The WSL Ubuntu workbench will be backed up and restarted. Projects and chats stay. You may need to sign in again. Verified stable updates install automatically after exit."),
                    "Threads", MessageBoxButtons.OKCancel) != DialogResult.OK) return 0;
                Directory.CreateDirectory(Desktop.Root);
                int code;
                using (var gate = Desktop.Enter())
                {
                    try { code = Install(!interactive && args[0] == "--update"); }
                    finally { gate.ReleaseMutex(); }
                }
                Desktop.Log("setup " + code);
                if (interactive)
                {
                    if (code == 0) Process.Start(Desktop.Launcher);
                    else Desktop.Failure(code);
                }
                return code;
            }
            catch (Exception e)
            {
                if (!verify) Desktop.Log("setup " + e.GetType().Name + " " + e.HResult);
                if (interactive) Desktop.Failure(21);
                return 21;
            }
        }
    }
}
