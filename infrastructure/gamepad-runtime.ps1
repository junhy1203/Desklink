$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$destination=Join-Path $root 'build\ViGEmClient.dll'
$package=Join-Path $env:TEMP 'desklink-vigem-1.21.256.nupkg'
$digest='FF460031B33E0882CD1166FE2D072D0FE97578480C61ED85DCCFA6C930FDB55E'
if (!(Test-Path $package) -or (Get-FileHash $package).Hash -ne $digest) {
    Invoke-WebRequest 'https://api.nuget.org/v3-flatcontainer/nefarius.vigem.client/1.21.256/nefarius.vigem.client.1.21.256.nupkg' -OutFile $package
}
if ((Get-FileHash $package).Hash -ne $digest) { throw 'Unexpected ViGEm package checksum' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[IO.Compression.ZipFile]::OpenRead($package)
try {
    $memory=[IO.MemoryStream]::new()
    $zip.GetEntry('lib/netstandard2.0/Nefarius.ViGEm.Client.dll').Open().CopyTo($memory)
    $library=[Reflection.Assembly]::Load($memory.ToArray())
    $native=$library.GetManifestResourceStream('costura64.vigemclient.dll')
    if ($native.ReadByte() -ne 77 -or $native.ReadByte() -ne 90) { throw 'Missing native x64 runtime' }
    $native.Position=0
    $output=[IO.File]::Create($destination)
    try { $native.CopyTo($output) } finally { $output.Dispose() }
} finally { $zip.Dispose() }
