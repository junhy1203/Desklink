[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Payload,
    [Parameter(Mandatory)][string]$Destination,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version
)
$ErrorActionPreference = 'Stop'
$root = Split-Path (Split-Path $PSScriptRoot)
if (!$Version) { $Version = (Get-Content (Join-Path $root 'server/VERSION') -Raw).Trim() }
$payloadRoot = (Resolve-Path -LiteralPath $Payload).Path
$destinationPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
$tools = Join-Path $root 'build\wix-3.14.1'
$zip = Join-Path $tools 'wix314-binaries.zip'
$digest = '6AC824E1642D6F7277D0ED7EA09411A508F6116BA6FAE0AA5F2C7DAA2FF43D31'
$work = Join-Path $root ('build\installer-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tools,$work,(Split-Path $destinationPath) -Force
if (!(Test-Path -LiteralPath $zip)) {
    Invoke-WebRequest 'https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip' -OutFile "$zip.download"
    if ((Get-FileHash -LiteralPath "$zip.download").Hash -ne $digest) { throw 'Unexpected WiX checksum.' }
    Move-Item -LiteralPath "$zip.download" -Destination $zip -Force
}
if ((Get-FileHash -LiteralPath $zip).Hash -ne $digest) { throw 'Unexpected WiX checksum.' }
$wix = Join-Path $work 'wix'
Expand-Archive -LiteralPath $zip -DestinationPath $wix -Force
$closer = Join-Path $work 'CloseHost.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:winexe /platform:x64 "/out:$closer" /reference:System.Security.dll /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll (Join-Path $PSScriptRoot 'CloseHost.cs')
if ($LASTEXITCODE) { throw 'Desklink installer helper compilation failed.' }

function Id([string]$path) {
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($path.ToLowerInvariant()))).Substring(0,32)
}
function Escape([string]$value) {
    [Security.SecurityElement]::Escape($value)
}

$components = [Collections.Generic.List[string]]::new()
function FolderXml([IO.DirectoryInfo]$directory) {
    foreach ($file in $directory.GetFiles() | Sort-Object Name) {
        $id = Id ($file.FullName.Substring($payloadRoot.Length + 1))
        $guid = [Guid]::ParseExact($id, 'N')
        $components.Add("<ComponentRef Id='C_$id'/>")
        "<Component Id='C_$id' Guid='$guid' Win64='yes'><File Id='F_$id' Source='$(Escape $file.FullName)'/>" +
        "<RegistryValue Root='HKCU' Key='Software\Desklink\Setup\Files' Name='$id' Type='integer' Value='1' KeyPath='yes'/></Component>"
    }
    foreach ($child in $directory.GetDirectories() | Sort-Object Name) {
        $id = Id ($child.FullName.Substring($payloadRoot.Length + 1))
        "<Directory Id='D_$id' Name='$(Escape $child.Name)'>"
        FolderXml $child
        '</Directory>'
    }
}

$files = @(FolderXml (Get-Item -LiteralPath $payloadRoot))
$fragment = Join-Path $work 'Files.wxs'
@"
<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">
  <Fragment><DirectoryRef Id="INSTALLFOLDER">
  $($files -join "`n")
  </DirectoryRef><ComponentGroup Id="HostFiles">$($components -join '')</ComponentGroup></Fragment>
</Wix>
"@ | Set-Content -LiteralPath $fragment -Encoding utf8

$icon = Join-Path $root 'host\dashboard\desklink.ico'
if (!(Test-Path -LiteralPath $icon)) { $icon = Join-Path $payloadRoot 'build\desktop\DesklinkDashboard.exe' }
$welcome = Join-Path $PSScriptRoot 'setup.rtf'
$source = Join-Path $PSScriptRoot 'Desklink.wxs'
$objects = $work + '\'
& (Join-Path $wix 'candle.exe') -nologo -arch x64 "-dProductVersion=$Version" "-dCloseHost=$closer" "-dIconFile=$icon" "-dWelcomeText=$welcome" -out $objects $source $fragment
if ($LASTEXITCODE) { throw 'Windows installer source validation failed.' }
& (Join-Path $wix 'light.exe') -nologo -ext (Join-Path $wix 'WixUIExtension.dll') -sice:ICE64 -out $destinationPath (Join-Path $work 'Desklink.wixobj') (Join-Path $work 'Files.wixobj')
if ($LASTEXITCODE) { throw 'Windows installer packaging failed.' }
Get-FileHash -LiteralPath $destinationPath
