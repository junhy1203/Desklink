#Requires -RunAsAdministrator
[CmdletBinding()]
param([ValidateRange(2,8)][int]$Capacity=4)
$ErrorActionPreference='Stop'
$config=Join-Path $env:SystemDrive 'VirtualDisplayDriver\vdd_settings.xml'
if (!(Test-Path -LiteralPath $config -PathType Leaf)) {
    throw 'Install MttVDD and place its vdd_settings.xml in C:\VirtualDisplayDriver first.'
}
$devices=@(Get-PnpDevice -Class Display -PresentOnly | Where-Object {
    (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName DEVPKEY_Device_HardwareIds).Data -contains 'Root\MttVDD'
})
if ($devices.Count -ne 1) {throw 'Expected exactly one installed MttVDD adapter.'}
$xml=New-Object System.Xml.XmlDocument
$xml.PreserveWhitespace=$true
$xml.XmlResolver=$null
$xml.Load($config)
$count=$xml.SelectSingleNode('/vdd_settings/monitors/count')
if (!$count) {throw 'Cannot find the monitor count in MttVDD settings.'}
if ([int]$count.InnerText -eq $Capacity -and $devices[0].Status -eq 'OK') {return}
$device=$devices[0].InstanceId
$backup="$config.desklink-$([Guid]::NewGuid().ToString('N')).bak"
$temp="$config.$([Guid]::NewGuid().ToString('N')).tmp"
$count.InnerText=[string]$Capacity
$xml.Save($temp)
[IO.File]::Replace($temp,$config,$backup)
function Restart-Adapter {
    & "$env:windir\System32\pnputil.exe" /restart-device $device
    if ($LASTEXITCODE -ne 0){throw "MttVDD restart failed ($LASTEXITCODE)"}
    $until=(Get-Date).AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 500
        if((Get-PnpDevice -InstanceId $device).Status -eq 'OK'){return}
    }while((Get-Date) -lt $until)
    throw 'MttVDD did not return to the ready state.'
}
try {Restart-Adapter}
catch {
    Copy-Item -LiteralPath $backup -Destination $config -Force
    Restart-Adapter
    throw 'Display preparation failed. Previous settings restored.'
}
Write-Output "Prepared $Capacity virtual outputs. Previous settings: $backup"
