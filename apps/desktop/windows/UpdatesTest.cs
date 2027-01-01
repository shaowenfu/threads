using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace ThreadsDesktop
{
    internal static class UpdatesTest
    {
        private const string Latest = "https://api.github.com/repos/shaowenfu/threads/releases/latest";
        private const string AssetUrl = "https://github.com/shaowenfu/threads/releases/download/v2.10.3/ThreadsSetup.exe";
        private const string ReleaseUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/fixture/example?sig=synthetic";
        private const string AlternateUrl = "https://objects.githubusercontent.com/github-production-release-asset-2e65be/fixture/example";
        private static readonly byte[] Data = Encoding.UTF8.GetBytes("synthetic installer bytes, never executed");
        private static readonly byte[] Tampered = Encoding.UTF8.GetBytes("Synthetic installer bytes, never executed");
        private static readonly string Hash = GetHash(Data);
        private static readonly string Digest = "sha256:" + Hash;

        public static void Main(string[] args)
        {
            Assert(AppDomain.CurrentDomain.SetupInformation.TargetFrameworkName == ".NETFramework,Version=v4.8",
                "The Windows executable must target .NET Framework 4.8 to use the system TLS defaults.");
            Assert(args.Length == 1, "Supply the isolated Windows test directory.");
            string root = Path.GetFullPath(args[0]);
            VersionsAndMetadata(root);
            DownloadLinks(root);
            DataAndCache(root);
            Console.WriteLine("Offline Windows update checks passed.");
        }

        private static void VersionsAndMetadata(string root)
        {
            string cache = Path.Combine(root, "metadata");
            var invalidInstalled = new Fixture();
            Assert(Updates.Check("2.10.3.0", cache, invalidInstalled.Open) == null, "A nonrelease installed version was accepted.");
            Assert(invalidInstalled.Requests.Count == 0, "An invalid installed version made a request.");

            foreach (string installed in new[] { "v2.10.3", "2.10.4", "3.0.0" })
                Assert(Metadata().Check(installed, cache) == null, "An equal or newer version downloaded an asset.");

            foreach (string tag in new[] { "2.10.3", "v2.10", "v2.10.3.0", "v02.10.3", "v2.10.3-beta", "v2.10.3\n", "v2147483648.0.0" })
                Assert(Metadata(tag: tag).Check("1.0.0", cache) == null, "Accepted an invalid tag: " + tag);

            Assert(Metadata(prerelease: true).Check("1.0.0", cache) == null, "Accepted a prerelease.");
            Assert(Metadata(draft: true).Check("1.0.0", cache) == null, "Accepted a draft.");
            Assert(Metadata(digest: null).Check("1.0.0", cache) == null, "Accepted a null digest.");
            Assert(Metadata(omitDigest: true).Check("1.0.0", cache) == null, "Accepted an asset without a digest.");
            Assert(Metadata(digest: "sha256:invalid").Check("1.0.0", cache) == null, "Accepted malformed digest.");
            Assert(Metadata(digest: "sha512:" + Hash).Check("1.0.0", cache) == null, "Accepted a different digest algorithm.");
            Assert(Metadata(size: 0).Check("1.0.0", cache) == null, "Accepted an empty asset.");
            Assert(Metadata(size: 768L * 1024 * 1024 + 1).Check("1.0.0", cache) == null, "Accepted an oversized asset.");
            Assert(Metadata(name: "ThreadsSetup.zip").Check("1.0.0", cache) == null, "Accepted a different asset.");
            Assert(Metadata(duplicate: true).Check("1.0.0", cache) == null, "Accepted ambiguous assets.");

            var invalidJson = new Fixture();
            invalidJson.Add(Latest, 200, Encoding.UTF8.GetBytes("{malformed"));
            Assert(invalidJson.Check("1.0.0", cache) == null, "Malformed JSON was accepted.");
            var oversized = new Fixture();
            oversized.Add(Latest, 200, new byte[1024 * 1024 + 1], length: -1);
            Assert(oversized.Check("1.0.0", cache) == null, "An oversized chunked manifest was accepted.");
            var movedApi = new Fixture();
            movedApi.Add(Latest, 302, null, "https://api.github.com/repos/other/place/releases/latest");
            Assert(movedApi.Check("1.0.0", cache) == null, "An API redirect was followed.");
            Assert(!Directory.Exists(cache), "Invalid metadata created an update cache.");
            Assert(Updates.Check("1.0.0", cache, (uri, timeout) => {
                throw new System.Net.WebException("synthetic timeout", System.Net.WebExceptionStatus.Timeout);
            }) == null, "An unavailable update endpoint did not fail safely.");
        }

        private static void DownloadLinks(string root)
        {
            string cache = Path.Combine(root, "links");
            foreach (string address in new[] {
                "http://github.com/shaowenfu/threads/releases/download/v2.10.3/ThreadsSetup.exe",
                "https://github.com/another/threads/releases/download/v2.10.3/ThreadsSetup.exe",
                AssetUrl + "?untrusted=1", AssetUrl.Replace("v2.10.3", "v2.10.4"),
                AssetUrl.Replace("ThreadsSetup.exe", "OtherSetup.exe")
            })
                Assert(Metadata(address: address).Check("1.0.0", cache) == null, "An unexpected asset URL was accepted: " + address);

            foreach (string address in new[] {
                "https://example.invalid/ThreadsSetup.exe",
                "https://release-assets.githubusercontent.com.example.invalid/github-production-release-asset/fixture",
                "https://github.com/another/threads/releases/download/v2.10.3/ThreadsSetup.exe",
                "http://release-assets.githubusercontent.com/github-production-release-asset/fixture",
                "https://name@release-assets.githubusercontent.com/github-production-release-asset/fixture",
                "https://release-assets.githubusercontent.com:8443/github-production-release-asset/fixture",
                "https://release-assets.githubusercontent.com/other-path/fixture",
                "/github-production-release-asset/fixture"
            })
            {
                var bad = Metadata();
                bad.Add(AssetUrl, 302, null, address);
                Assert(bad.Check("1.0.0", cache) == null, "An untrusted redirect was followed: " + address);
            }
            var loop = Metadata();
            loop.Add(AssetUrl, 302, null, ReleaseUrl);
            loop.Add(ReleaseUrl, 307, null, AlternateUrl);
            loop.Add(AlternateUrl, 308, null, ReleaseUrl);
            Assert(loop.Check("1.0.0", cache) == null, "The redirect limit was not enforced.");

            // This advertised size must reach the download request so real installers
            // of this size fit. The mismatched empty response is never staged.
            var fullSize = Metadata(size: 335L * 1024 * 1024);
            fullSize.Add(AssetUrl, 200, null);
            Assert(fullSize.Check("2.9.9", cache) == null, "Accepted an incomplete full-size installer.");

            var valid = Metadata();
            valid.Add(AssetUrl, 302, null, ReleaseUrl);
            valid.Add(ReleaseUrl, 200, Data);
            string file = valid.Check("2.9.9", cache);
            Assert(file != null && Path.IsPathRooted(file) && Path.GetFileName(file) == "ThreadsSetup.exe", "Missing absolute installer path.");
            Assert(GetHash(File.ReadAllBytes(file)) == Hash, "The redirected asset did not match.");
            Assert(valid.Requests.Count == 3, "Unexpected request count for a valid redirect.");
        }

        private static void DataAndCache(string root)
        {
            string cache = Path.Combine(root, "contents");
            var truncated = Metadata();
            truncated.Add(AssetUrl, 200, new byte[Data.Length - 1], length: -1);
            Assert(truncated.Check("1.0.0", cache) == null, "Accepted a response shorter than the asset size.");
            var trailing = Metadata();
            trailing.Add(AssetUrl, 200, new byte[Data.Length + 1], length: -1);
            Assert(trailing.Check("1.0.0", cache) == null, "Accepted a response larger than the asset size.");
            var mismatchedHeader = Metadata();
            mismatchedHeader.Add(AssetUrl, 200, Data, length: Data.Length + 1);
            Assert(mismatchedHeader.Check("1.0.0", cache) == null, "Accepted a mismatched Content-Length.");
            var corrupted = Metadata();
            corrupted.Add(AssetUrl, 200, Tampered);
            Assert(corrupted.Check("1.0.0", cache) == null, "Accepted same-size tampered bytes.");
            Assert(Directory.GetFiles(cache, "*.exe", SearchOption.AllDirectories).Length == 0, "Invalid installer bytes entered the cache.");

            var valid = Metadata();
            valid.Add(AssetUrl, 200, Data, length: -1);
            string file = valid.Check("1.0.0", cache);
            Assert(file != null && GetHash(File.ReadAllBytes(file)) == Hash, "Did not stage verified bytes.");
            Assert(Metadata().Check("1.0.0", cache) == file, "A verified cached installer was not reused.");
            File.WriteAllBytes(file, Tampered);
            var wrongAgain = Metadata();
            wrongAgain.Add(AssetUrl, 200, Tampered);
            Assert(wrongAgain.Check("1.0.0", cache) == null, "A damaged cache was treated as verified.");
            var repair = Metadata();
            repair.Add(AssetUrl, 200, Data);
            Assert(repair.Check("1.0.0", cache) == file, "Did not replace the damaged cached file.");
            Assert(GetHash(File.ReadAllBytes(file)) == Hash, "Cached repair has a wrong digest.");
            Assert(Directory.GetFiles(cache, "*.download", SearchOption.AllDirectories).Length == 0, "Temporary files were left after staging.");
        }

        private static Fixture Metadata(string tag = "v2.10.3", string address = AssetUrl, string digest = "fixture-digest",
            long size = -1, bool prerelease = false, bool draft = false, string name = "ThreadsSetup.exe", bool duplicate = false, bool omitDigest = false)
        {
            var asset = new Dictionary<string, object> {
                { "name", name }, { "browser_download_url", address }, { "size", size < 0 ? Data.Length : size },
            };
            if (!omitDigest) asset.Add("digest", digest == "fixture-digest" ? Digest : digest);
            var release = new { tag_name = tag, draft = draft, prerelease = prerelease, assets = duplicate ? new[] { asset, asset } : new[] { asset } };
            var fixture = new Fixture();
            fixture.Add(Latest, 200, Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(release)));
            return fixture;
        }

        private static string GetHash(byte[] bytes)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }

        private static void Assert(bool condition, string message)
        {
            if (!condition) throw new Exception(message);
        }

        private sealed class Fixture
        {
            private readonly Dictionary<string, Updates.Response> responses = new Dictionary<string, Updates.Response>();
            internal readonly List<string> Requests = new List<string>();

            internal void Add(string url, int status, byte[] data, string to = null, long length = -2)
            {
                responses.Add(url, new Updates.Response(status, length == -2 ? (data == null ? 0 : data.Length) : length,
                    to, data == null ? null : new MemoryStream(data)));
            }

            internal Updates.Response Open(Uri uri, int timeout)
            {
                Assert(timeout > 0 && timeout <= 10000, "An unusable request timeout was supplied.");
                Updates.Response result;
                string url = uri.AbsoluteUri;
                Requests.Add(url);
                Assert(responses.TryGetValue(url, out result), "Unexpected or repeated request: " + url);
                responses.Remove(url);
                return result;
            }

            internal string Check(string version, string cache)
            {
                string result = Updates.Check(version, cache, Open);
                Assert(responses.Count == 0, "Fixture did not use all expected responses.");
                return result;
            }
        }
    }
}
