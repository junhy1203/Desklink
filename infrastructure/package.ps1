[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$WebDestination,
    [string]$HostExecutable,
    [string]$CaptureExecutable,
    [string]$AndroidApk,
    [switch]$WindowsInstaller,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version = '1.0.3'
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$stage=Join-Path $root ('build\package-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path "$stage\build","$stage\clients\web",$WebDestination -Force
if(!$HostExecutable){$HostExecutable=Join-Path $root 'DesklinkHost.exe'}
if(!$CaptureExecutable){$CaptureExecutable=Join-Path $root 'build\desk-capture.exe'}
Copy-Item -LiteralPath $HostExecutable -Destination "$stage\DesklinkHost.exe"
& "$PSScriptRoot\build-dashboard.ps1"
Copy-Item -LiteralPath "$root\build\desktop" -Destination "$stage\build" -Recurse
Copy-Item -LiteralPath "$PSScriptRoot\Prepare-VirtualMonitors.ps1" -Destination $stage
Copy-Item -LiteralPath "$root\build\desk-input.exe" -Destination "$stage\build"
Copy-Item -LiteralPath $CaptureExecutable -Destination "$stage\build\desk-capture.exe"
& "$PSScriptRoot\gamepad-runtime.ps1"
Copy-Item -LiteralPath "$root\build\ViGEmClient.dll","$root\host\ViGEm-LICENSE.txt" -Destination "$stage\build"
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

