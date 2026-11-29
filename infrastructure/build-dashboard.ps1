[CmdletBinding()]
param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
if (!$OutputDirectory) { $OutputDirectory = Join-Path $root 'build\desktop' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$version = '1.0.2903.40'
$file = "microsoft.web.webview2.$version.nupkg"
$digest = 'EF128016DD1E51C59178C827ED5B8AA3322C57AFA8675D930F8109505542AD74'
$sdk = Join-Path $root "build\webview2-sdk-$version"
$cache = Join-Path $env:USERPROFILE ".nuget\packages\microsoft.web.webview2\$version\$file"
$archive = Join-Path $root "build\$file"
$null = New-Item -ItemType Directory -Path $sdk,$OutputDirectory -Force
if (!(Test-Path -LiteralPath $archive)) {
    if (Test-Path -LiteralPath $cache) { Copy-Item -LiteralPath $cache -Destination $archive }
    else {
        $download = "$archive.download"
        Invoke-WebRequest -UseBasicParsing "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/$file" -OutFile $download
        if ((Get-FileHash -LiteralPath $download).Hash -ne $digest) { throw 'Unexpected WebView2 SDK checksum.' }
        Move-Item -LiteralPath $download -Destination $archive
    }
}
if ((Get-FileHash -LiteralPath $archive).Hash -ne $digest) { throw 'Unexpected WebView2 SDK checksum.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$files = @{
    'lib/net462/Microsoft.Web.WebView2.Core.dll' = 'Microsoft.Web.WebView2.Core.dll'
    'lib/net462/Microsoft.Web.WebView2.WinForms.dll' = 'Microsoft.Web.WebView2.WinForms.dll'
    'build/native/x64/WebView2Loader.dll' = 'WebView2Loader.dll'
    'LICENSE.txt' = 'WebView2-LICENSE.txt'
    'NOTICE.txt' = 'WebView2-NOTICE.txt'
}
$package = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($path in $files.Keys) {
        $entry = $package.GetEntry($path)
        if (!$entry) { throw "WebView2 SDK is missing $path" }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,(Join-Path $sdk $files[$path]),$true)
    }
} finally { $package.Dispose() }
$source = Join-Path $root 'host\dashboard'
$exe = Join-Path $OutputDirectory 'DesklinkDashboard.exe'
$compile = @('/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001','/langversion:5',
    "/out:$exe","/win32manifest:$source\DesklinkDashboard.manifest",'/reference:System.Web.Extensions.dll',
    "/reference:$sdk\Microsoft.Web.WebView2.Core.dll","/reference:$sdk\Microsoft.Web.WebView2.WinForms.dll",
    "$source\DesklinkDashboard.cs")
& $compiler @compile
if ($LASTEXITCODE -ne 0) { throw "Desklink dashboard compilation exited $LASTEXITCODE" }
foreach ($name in $files.Values) { Copy-Item -LiteralPath (Join-Path $sdk $name) -Destination $OutputDirectory -Force }
Copy-Item -LiteralPath "$source\DesklinkDashboard.exe.config" -Destination $OutputDirectory -Force
Write-Output $exe
