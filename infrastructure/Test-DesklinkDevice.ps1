[CmdletBinding()]
param(
    [ValidateSet('Status','Run','Stop')][string]$Action = 'Run',
    [ValidateRange(0,3600)][int]$WaitSeconds = 120,
    [string]$Session,
    [ValidateRange(5,120)][int]$Seconds = 30,
    [ValidateRange(0,200)][int]$PlayoutDelayMs,
    [ValidateRange(15,120)][int]$Fps,
    [ValidateRange(1,500)][int]$Mbps,
    [ValidateRange(1,3)][int]$Preset
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Net.Http
$profileDir = Join-Path $env:LOCALAPPDATA 'Desklink'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $profileDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ("Desklink-HostState-" + $identity.User.Value)
}
$managerPath = Join-Path $profileDir 'manager.bin'
$plain = [Security.Cryptography.ProtectedData]::Unprotect(
    [IO.File]::ReadAllBytes($managerPath), $null,
    [Security.Cryptography.DataProtectionScope]::CurrentUser)
try {
    $manager = [Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json
} finally {
    [Array]::Clear($plain, 0, $plain.Length)
}
$base = [Uri]("http://" + $manager.Addr)
$hostIP = $null
if (![Net.IPAddress]::TryParse($base.DnsSafeHost, [ref]$hostIP) -or ![Net.IPAddress]::IsLoopback($hostIP)) {
    throw 'Desklink manager must be on this computer.'
}
$client = [Net.Http.HttpClient]::new([Net.Http.HttpClientHandler]@{ UseProxy = $false; AllowAutoRedirect = $false })
$client.Timeout = [TimeSpan]::FromSeconds(5)
$client.DefaultRequestHeaders.Add('Authorization', "Bearer $($manager.Token)")
$client.DefaultRequestHeaders.Add('Origin', $base.GetLeftPart([UriPartial]::Authority))

function Invoke-Manager([hashtable]$InputData) {
    $body = [Net.Http.StringContent]::new(($InputData | ConvertTo-Json -Compress), [Text.Encoding]::UTF8, 'application/json')
    try {
        $response = $client.PostAsync([Uri]::new($base, '/manager'), $body).GetAwaiter().GetResult()
        try {
            $result = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            if (!$response.IsSuccessStatusCode) { throw "Desklink manager rejected $($InputData.action) ($([int]$response.StatusCode))." }
            return $result | ConvertFrom-Json
        } finally { $response.Dispose() }
    } finally { $body.Dispose() }
}

try {
    $status = Invoke-Manager @{action = 'device-test-status'}
    if ($Action -eq 'Status') { $status | ConvertTo-Json -Compress; return }
    if ($Action -eq 'Stop') {
        Invoke-Manager @{action = 'device-test-stop'; session = $status.session; run = $status.run} | ConvertTo-Json -Compress
        return
    }
    $deadline = [DateTime]::UtcNow.AddSeconds($WaitSeconds)
    while (!$status.ready -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $status = Invoke-Manager @{action = 'device-test-status'}
    }
    if (!$status.ready) { throw 'No approved Desklink controller connected before the wait deadline.' }
    if ($Session -and $Session -ne $status.session) { throw 'The selected Desklink session is not connected.' }
    $command = @{action = 'device-test-start'; session = $status.session; seconds = $Seconds}
    foreach ($key in 'PlayoutDelayMs','Fps','Mbps','Preset') {
        if ($PSBoundParameters.ContainsKey($key)) { $command[$key] = $PSBoundParameters[$key] }
    }
    $started = [DateTime]::UtcNow
    $run = Invoke-Manager $command
    $run | ConvertTo-Json -Compress
    $ackDeadline = $started.AddSeconds(5)
    $events = [Collections.Generic.HashSet[string]]::new()
    $log = Join-Path $profileDir 'Diagnostics\video.jsonl'
    try {
        do {
            Start-Sleep -Milliseconds 500
            foreach ($path in "$log.1", $log) {
                foreach ($line in (Get-Content -LiteralPath $path -Tail 30 -Encoding UTF8 -ErrorAction SilentlyContinue)) {
                    try { $event = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
                    if ($event.Session -eq $run.session -and ([DateTimeOffset]$event.Time).UtcDateTime -ge $started -and $events.Add($line)) {
                        Write-Output $line
                    }
                }
            }
            $status = Invoke-Manager @{action = 'device-test-status'}
            if (!$status.ready -or $status.session -ne $run.session -or $status.run -ne $run.run) {
                throw 'The test session disconnected or changed.'
            }
            if ($null -eq $status.ackRoundTripMs -and [DateTime]::UtcNow -ge $ackDeadline) {
                throw 'The viewer did not confirm the test. Open a viewer build that supports device testing.'
            }
        } while ($status.testing)
        if ($null -eq $status.ackRoundTripMs) { throw 'The viewer did not confirm the test.' }
        $status | ConvertTo-Json -Compress
    } finally {
        if ($status.testing -and $status.session -eq $run.session -and $status.run -eq $run.run) {
            try { $null = Invoke-Manager @{action = 'device-test-stop'; session = $run.session; run = $run.run} } catch {}
        }
    }
} finally { $client.Dispose() }
