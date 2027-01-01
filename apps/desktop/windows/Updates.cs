using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Cache;
using System.Runtime.Versioning;
using System.Security;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

// csc does not otherwise advertise the framework target to the runtime.
[assembly: TargetFramework(".NETFramework,Version=v4.8")]

namespace ThreadsDesktop
{
    internal static class Updates
    {
        private const string Latest = "https://api.github.com/repos/shaowenfu/threads/releases/latest";
        private const string Download = "https://github.com/shaowenfu/threads/releases/download/";
        private const string Installer = "ThreadsSetup.exe";
        private const int MetadataLimit = 1024 * 1024;
        private const long InstallerLimit = 768L * 1024 * 1024;
        private const int RequestTimeout = 10000;
        private const int CheckTimeout = 15 * 60 * 1000;
        private const int RedirectLimit = 2;

        private static readonly Regex Tag = new Regex(
            @"\Av(?:0|[1-9][0-9]{0,9})\.(?:0|[1-9][0-9]{0,9})\.(?:0|[1-9][0-9]{0,9})\z",
            RegexOptions.CultureInvariant);
        private static readonly Regex Digest = new Regex(@"\Asha256:[0-9a-fA-F]{64}\z", RegexOptions.CultureInvariant);

        internal static string Check(string currentVersion, string cache)
        {
            return Check(currentVersion, cache, OpenResponse);
        }

        // The injected reader lets the offline test exercise the same routing
        // and file checks without reaching GitHub or Windows installation.
        internal static string Check(string currentVersion, string cache, Func<Uri, int, Response> open)
        {
            if (String.IsNullOrWhiteSpace(cache) || String.IsNullOrEmpty(currentVersion)) return null;
            Version installed;
            string currentTag = currentVersion.StartsWith("v", StringComparison.Ordinal) ? currentVersion : "v" + currentVersion;
            if (!ReadVersion(currentTag, out installed)) return null;

            try
            {
                Stopwatch elapsed = Stopwatch.StartNew();
                Asset asset;
                using (Response response = open(new Uri(Latest), Remaining(elapsed)))
                {
                    if (response.Status != 200 || response.Length > MetadataLimit || response.Body == null) return null;
                    asset = ReadAsset(ReadMetadata(response.Body, elapsed), installed);
                }
                if (asset == null) return null;

                string root = Path.GetFullPath(cache);
                Directory.CreateDirectory(root);
                if (IsReparsePoint(root)) return null;
                string directory = Path.Combine(root, asset.Tag + "-" + asset.Hash);
                Directory.CreateDirectory(directory);
                if (IsReparsePoint(directory)) return null;
                string installer = Path.Combine(directory, Installer);
                if (File.Exists(installer) && IsReparsePoint(installer)) return null;
                if (Verified(installer, asset, elapsed)) return installer;

                string staged = Path.Combine(directory, Guid.NewGuid().ToString("N") + ".download");
                try
                {
                    if (!FetchAsset(open, asset, staged, elapsed) || !Verified(staged, asset, elapsed)) return null;
                    try
                    {
                        File.Move(staged, installer);
                    }
                    catch (IOException)
                    {
                        if (Verified(installer, asset, elapsed)) return installer;
                        if (!File.Exists(installer) || IsReparsePoint(installer)) return null;
                        File.Replace(staged, installer, null);
                    }
                    return installer;
                }
                finally
                {
                    try { File.Delete(staged); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
            catch (InvalidDataException) { return null; }
            catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            catch (WebException) { return null; }
            catch (SecurityException) { return null; }
            catch (CryptographicException) { return null; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
            catch (NotSupportedException) { return null; }
            catch (FormatException) { return null; }
            catch (OverflowException) { return null; }
        }

        private static bool ReadVersion(string tag, out Version version)
        {
            version = null;
            return tag != null && Tag.IsMatch(tag) && Version.TryParse(tag.Substring(1), out version);
        }

        private static Asset ReadAsset(string json, Version installed)
        {
            var serializer = new JavaScriptSerializer { MaxJsonLength = MetadataLimit, RecursionLimit = 32 };
            var release = serializer.DeserializeObject(json) as Dictionary<string, object>;
            if (release == null || !Object.Equals(Field(release, "draft"), false) ||
                !Object.Equals(Field(release, "prerelease"), false)) return null;
            string tag = Field(release, "tag_name") as string;
            Version version;
            if (!ReadVersion(tag, out version) || version.CompareTo(installed) <= 0) return null;
            var assets = Field(release, "assets") as object[];
            if (assets == null) return null;

            string address = Download + tag + "/" + Installer;
            Asset result = null;
            foreach (object item in assets)
            {
                var entry = item as Dictionary<string, object>;
                if (entry == null || !Object.Equals(Field(entry, "name"), Installer)) continue;
                if (result != null || !Object.Equals(Field(entry, "browser_download_url"), address)) return null;
                string digest = Field(entry, "digest") as string;
                if (digest == null || !Digest.IsMatch(digest)) return null;
                object size = Field(entry, "size");
                long length = size is int ? (int)size : size is long ? (long)size : 0;
                if (length <= 0 || length > InstallerLimit) return null;
                result = new Asset(tag, new Uri(address), digest.Substring(7).ToLowerInvariant(), length);
            }
            return result;
        }

        private static object Field(Dictionary<string, object> row, string field)
        {
            object value;
            return row.TryGetValue(field, out value) ? value : null;
        }

        private static bool FetchAsset(Func<Uri, int, Response> open, Asset asset, string staged, Stopwatch elapsed)
        {
            Uri target = asset.Address;
            for (int redirects = 0; redirects <= RedirectLimit; redirects++)
            {
                using (Response response = open(target, Remaining(elapsed)))
                {
                    if (response.Status == 200)
                    {
                        if ((response.Length >= 0 && response.Length != asset.Length) || response.Body == null) return false;
                        using (var output = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                            return CopyLimited(response.Body, output, asset.Length, elapsed) == asset.Length;
                    }
                    if (redirects == RedirectLimit || !IsRedirect(response.Status) ||
                        !TryReleaseRedirect(response.Location, out target)) return false;
                }
            }
            return false;
        }

        private static bool IsRedirect(int status)
        {
            return status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
        }

        private static bool TryReleaseRedirect(string location, out Uri target)
        {
            target = null;
            return location != null && location.StartsWith("https://", StringComparison.OrdinalIgnoreCase) &&
                Uri.TryCreate(location, UriKind.Absolute, out target) && target.Scheme == Uri.UriSchemeHttps &&
                target.IsDefaultPort && target.UserInfo.Length == 0 && target.Fragment.Length == 0 &&
                ((target.Host == "release-assets.githubusercontent.com" &&
                    target.AbsolutePath.StartsWith("/github-production-release-asset/", StringComparison.Ordinal)) ||
                 (target.Host == "objects.githubusercontent.com" &&
                    target.AbsolutePath.StartsWith("/github-production-release-asset-2e65be/", StringComparison.Ordinal)));
        }

        private static Response OpenResponse(Uri url, int timeout)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.AllowAutoRedirect = false;
            request.CachePolicy = new HttpRequestCachePolicy(HttpRequestCacheLevel.NoCacheNoStore);
            request.Credentials = null;
            request.Proxy = null;
            request.Timeout = timeout;
            request.ReadWriteTimeout = timeout;
            request.UserAgent = "ThreadsDesktop";
            if (url.AbsoluteUri == Latest) request.Accept = "application/vnd.github+json";
            HttpWebResponse response;
            try { response = (HttpWebResponse)request.GetResponse(); }
            catch (WebException error)
            {
                response = error.Response as HttpWebResponse;
                if (response == null) throw;
            }
            return new Response((int)response.StatusCode, response.ContentLength, response.Headers["Location"],
                response.GetResponseStream(), response);
        }

        private static string ReadMetadata(Stream input, Stopwatch elapsed)
        {
            using (var output = new MemoryStream())
            {
                CopyLimited(input, output, MetadataLimit, elapsed);
                return new UTF8Encoding(false, true).GetString(output.ToArray());
            }
        }

        private static long CopyLimited(Stream input, Stream output, long limit, Stopwatch elapsed)
        {
            var buffer = new byte[32768];
            long written = 0;
            while (true)
            {
                Remaining(elapsed);
                int read = input.Read(buffer, 0, (int)Math.Min(buffer.Length, limit - written + 1));
                if (read == 0) return written;
                if (written + read > limit) throw new InvalidDataException("Update response is too large.");
                output.Write(buffer, 0, read);
                written += read;
            }
        }

        private static int Remaining(Stopwatch elapsed)
        {
            long remaining = CheckTimeout - elapsed.ElapsedMilliseconds;
            if (remaining <= 0) throw new WebException("Update check timed out.");
            return (int)Math.Min(remaining, RequestTimeout);
        }

        private static bool Verified(string path, Asset asset, Stopwatch elapsed)
        {
            if (!File.Exists(path) || IsReparsePoint(path)) return false;
            using (var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA256 hash = SHA256.Create())
            {
                if (input.Length != asset.Length) return false;
                Remaining(elapsed);
                byte[] digest = hash.ComputeHash(input);
                Remaining(elapsed);
                var hex = new StringBuilder(digest.Length * 2);
                foreach (byte item in digest) hex.Append(item.ToString("x2", CultureInfo.InvariantCulture));
                return String.Equals(hex.ToString(), asset.Hash, StringComparison.Ordinal);
            }
        }

        private static bool IsReparsePoint(string path)
        {
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        }

        private sealed class Asset
        {
            internal readonly string Tag;
            internal readonly Uri Address;
            internal readonly string Hash;
            internal readonly long Length;

            internal Asset(string tag, Uri address, string hash, long length)
            {
                Tag = tag;
                Address = address;
                Hash = hash;
                Length = length;
            }
        }

        internal sealed class Response : IDisposable
        {
            internal readonly int Status;
            internal readonly long Length;
            internal readonly string Location;
            internal readonly Stream Body;
            private readonly IDisposable owner;

            internal Response(int status, long length, string location, Stream body, IDisposable owner = null)
            {
                Status = status;
                Length = length;
                Location = location;
                Body = body;
                this.owner = owner;
            }

            public void Dispose()
            {
                try { if (Body != null) Body.Dispose(); }
                finally { if (owner != null) owner.Dispose(); }
            }
        }
    }
}
