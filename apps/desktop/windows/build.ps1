[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Version,
    [Parameter(Mandatory=$true)][string]$WindowsArchive,
    [Parameter(Mandatory=$true)][string]$LinuxArchive,
    [Parameter(Mandatory=$true)][string]$OutFile
)
$ErrorActionPreference = 'Stop'
if ($Version -cnotmatch '\A(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\z' -or
    ($Version.Split('.') | Where-Object { [int]$_ -gt 65535 })) { throw 'Invalid desktop version' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$work = Join-Path ([IO.Path]::GetTempPath()) ('threads-setup-' + [Guid]::NewGuid().ToString('N'))
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile)
New-Item -ItemType Directory -Path $work | Out-Null
function Get-Digest([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
try {
    Copy-Item -LiteralPath $WindowsArchive -Destination (Join-Path $work 'windows.zip')
    Copy-Item -LiteralPath $LinuxArchive -Destination (Join-Path $work 'linux.tar.gz')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\assets\icon.ico') -Destination $work
    foreach ($file in 'Common.cs','Launcher.cs','Setup.cs','Updates.cs','workbench.sh','migrate.mjs') {
        $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot $file))
        [IO.File]::WriteAllText((Join-Path $work $file), $source.Replace("`r`n","`n"), [Text.UTF8Encoding]::new($false))
    }
    Push-Location $work
    try {
        $hashes = @('windows.zip','linux.tar.gz','workbench.sh','migrate.mjs','Common.cs','Launcher.cs','Setup.cs','Updates.cs','icon.ico') | ForEach-Object { Get-Digest $_ }
        Set-Content -LiteralPath inputs.txt -Value $hashes -Encoding Ascii
        $id = $Version + '-' + (Get-Digest inputs.txt).Substring(0,16)
        @"
using System.Reflection;
[assembly: AssemblyProduct("Threads")]
[assembly: AssemblyFileVersion("$Version.0")]
namespace ThreadsDesktop {
    internal static class Build {
        internal const string Id = "$id";
        internal const string Version = "$Version";
        internal const string Windows = "$($hashes[0])";
        internal const string Linux = "$($hashes[1])";
        internal const string Script = "$($hashes[2])";
        internal const string Migration = "$($hashes[3])";
    }
}
"@ | Set-Content -LiteralPath Build.cs -Encoding Ascii
        $common = @('/nologo','/optimize+','/platform:x64','/langversion:5','/codepage:65001','/target:winexe',
            '/win32icon:icon.ico','/reference:System.Windows.Forms.dll','/reference:Microsoft.CSharp.dll')
        & $compiler @common /out:ThreadsStart.exe /reference:System.Web.Extensions.dll Common.cs Build.cs Launcher.cs Updates.cs
        if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed' }
        $launcher = Get-Digest 'ThreadsStart.exe'
        "namespace ThreadsDesktop { internal static class Embedded { internal const string Launcher = ""$launcher""; } }" |
            Set-Content -LiteralPath Embedded.cs -Encoding Ascii
        & $compiler @common /out:ThreadsSetup.exe /reference:System.IO.Compression.FileSystem.dll /reference:System.IO.Compression.dll `
            '/resource:windows.zip,windows.zip' '/resource:linux.tar.gz,linux.tar.gz' '/resource:workbench.sh,workbench.sh' `
            '/resource:migrate.mjs,migrate.mjs' '/resource:ThreadsStart.exe,ThreadsStart.exe' Common.cs Build.cs Embedded.cs Setup.cs
        if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed' }
        [IO.File]::Copy((Join-Path $work 'ThreadsSetup.exe'), $output, $false)
        Write-Host "Built ThreadsSetup.exe ($id)"
    } finally { Pop-Location }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
