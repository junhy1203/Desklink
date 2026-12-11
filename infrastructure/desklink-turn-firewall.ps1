[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [string]$Bind,
    [switch]$Disable
)
$ErrorActionPreference = 'Stop'
$rules = @(
    @{ Name='MultiServer-Desklink-TURN-UDP'; Protocol='UDP'; LocalPort=@('3478','49160-49223') },
    @{ Name='MultiServer-Desklink-TURN-TCP'; Protocol='TCP'; LocalPort='3478' }
)
if (!$Disable) {
    $parsed = $null
    if (![Net.IPAddress]::TryParse($Bind,[ref]$parsed) -or $parsed.AddressFamily -ne 'InterNetwork') {
        throw 'An explicit TURN IPv4 bind address is required.'
    }
    $Executable = (Resolve-Path -LiteralPath $Executable).Path
}
foreach ($rule in $rules) {
    $existing = Get-NetFirewallRule -Name $rule.Name -ErrorAction SilentlyContinue
    if ($existing) { $existing | Remove-NetFirewallRule }
    if (!$Disable) {
        New-NetFirewallRule @rule -DisplayName $rule.Name -Program $Executable -LocalAddress $Bind `
            -Direction Inbound -Action Allow -Profile Any | Out-Null
    }
}
