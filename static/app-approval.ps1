param(
    [ValidateSet("install_skills")]
    [string]$Kind = "install_skills",
    [string]$SourceHost = "agent",
    [string]$AgentLabel = "current Agent",
    [string[]]$Operation = @(),
    [ValidateRange(10, 900)]
    [int]$TimeoutSeconds = 600
)

$ErrorActionPreference = "Stop"
$statePath = Join-Path $env:USERPROFILE ".alicerealm\app\bridge.json"
if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) {
    throw "AliceRealm App is not open. Install or open the App, then retry."
}

$state = Get-Content -Raw -Encoding UTF8 -LiteralPath $statePath | ConvertFrom-Json
if ($state.version -ne 1 -or [string]::IsNullOrWhiteSpace([string]$state.bridge_token)) {
    throw "AliceRealm App bridge state is invalid. Restart the App, then retry."
}
$baseUri = [Uri]([string]$state.base_url)
if ($baseUri.Scheme -ne "http" -or $baseUri.AbsolutePath -ne "/" -or
    $baseUri.Query -or $baseUri.Fragment -or
    $baseUri.Host -notin @("127.0.0.1", "::1", "localhost")) {
    throw "AliceRealm App bridge is not a loopback HTTP endpoint."
}

$headers = @{ Authorization = "Bearer $($state.bridge_token)" }
$body = @{
    kind = $Kind
    source_host = $SourceHost
    agent_label = $AgentLabel
    operations = @($Operation)
} | ConvertTo-Json -Depth 4
$created = Invoke-RestMethod -Method Post -Uri "$($baseUri.AbsoluteUri.TrimEnd('/'))/bridge/v1/requests" -Headers $headers -ContentType "application/json" -Body $body -TimeoutSec 10
$request = $created.data
if (-not $request.id) { throw "AliceRealm App returned an invalid approval request." }

$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 500
    $current = Invoke-RestMethod -Method Get -Uri "$($baseUri.AbsoluteUri.TrimEnd('/'))/bridge/v1/requests/$($request.id)" -Headers $headers -TimeoutSec 10
    $request = $current.data
    if ($request.status -eq "approved") {
        $request | ConvertTo-Json -Depth 8
        return
    }
    if ($request.status -in @("denied", "expired", "cancelled")) {
        throw "AliceRealm App permission $($request.status)."
    }
}
throw "Timed out waiting for AliceRealm App approval."
