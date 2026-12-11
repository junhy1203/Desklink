[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$WebDestination,
    [string]$HostExecutable,
    [string]$CaptureExecutable,
    [string]$AndroidApk,
    [switch]$WindowsInstaller,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [string]$InputExecutable,
    [string]$UpdateSignerExecutable,
    [string]$UpdateSigningKey
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
if (!$Version) { $Version = (Get-Content (Join-Path $root 'server/VERSION') -Raw).Trim() }
$stage=Join-Path $root ('build\package-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path "$stage\build","$stage\clients\web",$WebDestination -Force
if(!$HostExecutable){$HostExecutable=Join-Path $root 'DesklinkHost.exe'}
if(!$CaptureExecutable){$CaptureExecutable=Join-Path $root 'build\desk-capture.exe'}
if(!$InputExecutable){$InputExecutable=Join-Path $root 'build\desk-input.exe'}
Copy-Item -LiteralPath $HostExecutable -Destination "$stage\DesklinkHost.exe"
& "$PSScriptRoot\build-dashboard.ps1"
Copy-Item -LiteralPath "$root\build\desktop" -Destination "$stage\build" -Recurse
Copy-Item -LiteralPath "$PSScriptRoot\Prepare-VirtualMonitors.ps1" -Destination $stage
Copy-Item -LiteralPath "$PSScriptRoot\Test-DesklinkDevice.ps1" -Destination $stage
Copy-Item -LiteralPath $InputExecutable -Destination "$stage\build\desk-input.exe"
Copy-Item -LiteralPath $CaptureExecutable -Destination "$stage\build\desk-capture.exe"
& "$PSScriptRoot\gamepad-runtime.ps1"
Copy-Item -LiteralPath "$root\build\ViGEmClient.dll","$root\host\ViGEm-LICENSE.txt" -Destination "$stage\build"
$previousPath = $env:Path
try {
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
    foreach ($helper in 'desk-input.exe', 'desk-capture.exe') {
        $process = Start-Process -FilePath "$stage\build\$helper" -ArgumentList '--self-test' -WorkingDirectory "$stage\build" -WindowStyle Hidden -PassThru
        try {
            if (!$process.WaitForExit(10000)) {
                $process.Kill()
                throw "$helper did not start from the packaged directory."
            }
            if ($process.ExitCode -ne 0) {
                throw ('{0} failed its packaged start check (0x{1:X8}).' -f $helper, $process.ExitCode)
            }
        } finally { $process.Dispose() }
    }
} finally { $env:Path = $previousPath }
Copy-Item -LiteralPath "$root\clients\web\dist" -Destination "$stage\clients\web" -Recurse
Copy-Item -Path "$root\clients\web\dist\*" -Destination $WebDestination -Recurse -Force
if ($AndroidApk) {
    $downloads = Join-Path $WebDestination 'desklink-downloads'
    $null = New-Item -ItemType Directory -Path $downloads -Force
    Copy-Item -LiteralPath $AndroidApk -Destination (Join-Path $downloads 'Desklink.apk')
}
Compress-Archive -Path "$stage\*" -DestinationPath (Join-Path $WebDestination 'Desklink-Windows.zip') -Force
Copy-Item -LiteralPath (Join-Path $WebDestination 'Desklink-Windows.zip') -Destination (Join-Path $WebDestination 'Desklink-Windows-displays-r1.zip') -Force
if ($WindowsInstaller) {
    & (Join-Path $PSScriptRoot 'installer\build.ps1') -Payload $stage -Destination (Join-Path $WebDestination 'Desklink-Windows.msi') -Version $Version
}
if ($UpdateSignerExecutable -or $UpdateSigningKey) {
    if (!$WindowsInstaller -or !$UpdateSignerExecutable -or !$UpdateSigningKey) {
        throw 'A signed host update requires a Windows installer, signer and signing key.'
    }
    $payload = Join-Path $stage 'desklink-update-payload.zip'
    $installer = Join-Path $WebDestination 'Desklink-Windows.msi'
    $portable = Join-Path $WebDestination 'Desklink-Windows.zip'
    $update = [IO.Path]::GetFullPath((Join-Path $WebDestination 'desklink-update.msrelease'))
    Compress-Archive -LiteralPath $installer,$portable -DestinationPath $payload -CompressionLevel NoCompression
    $arguments = @('--pack-release',('"'+$payload+'"'),('"'+(Resolve-Path -LiteralPath $UpdateSigningKey).Path+'"'),('"'+$update+'"'),"desklink-windows-v$Version")
    $signer = Start-Process -FilePath (Resolve-Path -LiteralPath $UpdateSignerExecutable).Path -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
    if ($signer.ExitCode -or !(Test-Path -LiteralPath $update -PathType Leaf)) { throw 'Host update signing failed.' }
}

