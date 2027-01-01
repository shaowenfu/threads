$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('threads-apply-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null

try {
    $fixtureSource = Join-Path $temp 'Fixture.cs'
    @'
using System.IO;
using System.Reflection;
class Fixture
{
    static int Main(string[] args)
    {
        var folder = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        File.WriteAllLines(Path.Combine(folder, "ran.txt"), args);
        return args.Length == 1 && args[0] == "--update" && Directory.GetCurrentDirectory() == folder ? 0 : 9;
    }
}
'@ | Set-Content -LiteralPath $fixtureSource -Encoding UTF8
    $fixture = Join-Path $temp 'Fixture.exe'
    & $compiler /nologo /codepage:65001 /langversion:5 /target:winexe "/out:$fixture" $fixtureSource
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the harmless fixture.' }

    $testSource = Join-Path $temp 'ApplyTest.cs'
    @'
using System;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace ThreadsDesktop
{
    internal static class Build
    {
        internal const string Id = "apply-test";
        internal const string Version = "1.0.0";
        internal const string Linux = "offline-fixture";
    }

    internal static class ApplyTest
    {
        internal static void Main(string[] args)
        {
            string root = args[0];
            var flags = BindingFlags.Static | BindingFlags.NonPublic;
            // Redirect Apply's diagnostic log before invoking it. Never call
            // Launcher.Main, WSL, or the Windows registration helpers.
            typeof(Desktop).GetField("Root", flags).SetValue(null, root);
            Assert(Desktop.Root == root, "The launcher log was not isolated.");

            byte[] fixture = File.ReadAllBytes(args[1]);
            string hash;
            using (var sha = SHA256.Create())
                hash = BitConverter.ToString(sha.ComputeHash(fixture)).Replace("-", "").ToLowerInvariant();

            const string metadataUrl = "https://api.github.com/repos/shaowenfu/threads/releases/latest";
            const string assetUrl = "https://github.com/shaowenfu/threads/releases/download/v2.0.0/ThreadsSetup.exe";
            var metadata = new JavaScriptSerializer().Serialize(new {
                tag_name = "v2.0.0", draft = false, prerelease = false,
                assets = new[] { new {
                    name = "ThreadsSetup.exe", size = fixture.Length, digest = "sha256:" + hash, browser_download_url = assetUrl
                } }
            });
            int requests = 0;
            string path = Updates.Check(Build.Version, Path.Combine(root, "cache"), (uri, timeout) => {
                requests++;
                byte[] body;
                if (uri.AbsoluteUri == metadataUrl) body = Encoding.UTF8.GetBytes(metadata);
                else if (uri.AbsoluteUri == assetUrl) body = fixture;
                else throw new Exception("Unexpected offline fixture URL: " + uri);
                return new Updates.Response(200, body.Length, null, new MemoryStream(body));
            });
            Assert(path != null && requests == 2, "The real update checker did not stage the fixture.");

            MethodInfo apply = typeof(Launcher).GetMethod("Apply", flags);
            Assert(apply != null, "The launcher Apply method was not found.");
            string marker = Path.Combine(Path.GetDirectoryName(path), "ran.txt");
            apply.Invoke(null, new object[] { path });
            Assert(File.Exists(marker), "The verified fixture did not start.");
            string[] received = File.ReadAllLines(marker);
            Assert(received.Length == 1 && received[0] == "--update", "The fixture received unexpected arguments.");
            string log = File.ReadAllText(Path.Combine(root, "setup.log"));
            Assert(log.Contains("update-exit 0"), "The launcher did not observe a successful fixture exit.");

            File.Delete(marker);
            // An appended byte changes the digest without damaging PE headers.
            using (var file = File.Open(path, FileMode.Append)) file.WriteByte(0);
            apply.Invoke(null, new object[] { path });
            Assert(!File.Exists(marker), "The launcher started a tampered cache file.");

            string wrongFolder = Path.Combine(root, "v2.0.0-" + new string('0', 64));
            Directory.CreateDirectory(wrongFolder);
            string wrongPath = Path.Combine(wrongFolder, "ThreadsSetup.exe");
            File.WriteAllBytes(wrongPath, fixture);
            apply.Invoke(null, new object[] { wrongPath });
            Assert(!File.Exists(Path.Combine(wrongFolder, "ran.txt")), "The launcher started a file under a mismatched digest.");
            Assert(File.ReadAllText(Path.Combine(root, "setup.log")) == log, "A rejected fixture reached process launch.");
            Console.WriteLine("Offline Windows Apply integration passed.");
        }

        private static void Assert(bool condition, string message)
        {
            if (!condition) throw new Exception(message);
        }
    }
}
'@ | Set-Content -LiteralPath $testSource -Encoding UTF8

    $sources = @($testSource)
    foreach ($file in 'Launcher.cs', 'Common.cs', 'Updates.cs') {
        $copy = Join-Path $temp $file
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $copy
        $sources += $copy
    }
    $output = Join-Path $temp 'ApplyTest.exe'
    $references = @('/reference:System.Windows.Forms.dll', '/reference:Microsoft.CSharp.dll', '/reference:System.Web.Extensions.dll')
    & $compiler /nologo /codepage:65001 /langversion:5 /target:exe /main:ThreadsDesktop.ApplyTest @references "/out:$output" $sources
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the real launcher with its offline harness.' }
    & $output $temp $fixture
    if ($LASTEXITCODE -ne 0) { throw 'The offline launcher Apply test failed.' }
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force
}
