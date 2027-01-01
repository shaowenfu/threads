$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
$directory = Join-Path ([IO.Path]::GetTempPath()) ('threads-updates-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $directory | Out-Null

try {
    $implementation = Join-Path $directory 'Updates.cs'
    $test = Join-Path $directory 'UpdatesTest.cs'
    $output = Join-Path $directory 'UpdatesTest.exe'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Updates.cs') -Destination $implementation
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'UpdatesTest.cs') -Destination $test
    & $compiler /nologo /codepage:65001 /langversion:5 /target:exe /reference:System.Web.Extensions.dll "/out:$output" $implementation $test
    if ($LASTEXITCODE -ne 0) { throw "The C# 5 update tests did not compile." }
    & $output $directory
    if ($LASTEXITCODE -ne 0) { throw "The offline update tests did not pass." }
} finally {
    Remove-Item -LiteralPath $directory -Recurse -Force
}
