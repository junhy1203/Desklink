[CmdletBinding()]
param(
    [string]$Listen = '127.0.0.1:8180',
    [string]$Certificate,
    [string]$PrivateKey,
    [string]$FFmpeg = $env:DESK_FFMPEG,
    [ValidateRange(1,120)][int]$Fps = 60,
    [ValidateRange(1,500)][int]$Mbps = 12,
    [ValidateRange(0,65535)][int]$UsbMediaPort = 0,
    [switch]$AllowClipboard,
    [switch]$AllowHostChanges
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
if (!$FFmpeg) {
    $installed = Get-Command ffmpeg.exe -ErrorAction SilentlyContinue
    if ($installed) { $FFmpeg = $installed.Source }
    else {
        $FFmpeg = Join-Path $env:LOCALAPPDATA 'RemoteDeskTools\ffmpeg-9.1-essentials_build\bin\ffmpeg.exe'
    }
}
$arguments = @('-listen', $Listen, '-ffmpeg', $FFmpeg, '-input', (Join-Path $root 'build\desk-input.exe'),
    '-web', (Join-Path $root 'clients\web\dist'), '-fps', $Fps, '-mbps', $Mbps)
if ($Certificate) { $arguments += @('-cert', $Certificate) }
if ($PrivateKey) { $arguments += @('-key', $PrivateKey) }
if ($UsbMediaPort) { $arguments += @('-usb-media-port', "$UsbMediaPort") }
if ($AllowClipboard) { $arguments += '-allow-clipboard' }
if ($AllowHostChanges) { $arguments += '-allow-host-changes' }
& (Join-Path $root 'build\desklink.exe') @arguments
exit $LASTEXITCODE

