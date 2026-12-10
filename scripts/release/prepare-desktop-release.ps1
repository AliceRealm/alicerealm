param(
    [string]$OutputRoot = "",
    [string]$ReleaseNotes = "AliceRealm desktop improvements and fixes."
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$configPath = Join-Path $repoRoot "desktop\src-tauri\tauri.conf.json"
$config = Get-Content -Raw -Encoding UTF8 -LiteralPath $configPath | ConvertFrom-Json
$version = [string]$config.version
if ($version -notmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    throw "Invalid desktop version: $version"
}

if ([string]::IsNullOrWhiteSpace($OutputRoot)) {
    $OutputRoot = Join-Path $repoRoot "build\desktop-release"
}
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
$buildRoot = [IO.Path]::GetFullPath((Join-Path $repoRoot "build"))
if (-not $OutputRoot.StartsWith($buildRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "Desktop release output must remain under build/: $OutputRoot"
}

$bundleRoot = Join-Path $repoRoot "desktop\src-tauri\target\release\bundle\nsis"
$application = Join-Path $repoRoot "desktop\src-tauri\target\release\alicerealm-desktop.exe"
$installerName = "AliceRealm_${version}_x64-setup.exe"
$installer = Join-Path $bundleRoot $installerName
$signature = "$installer.sig"
foreach ($path in @($application, $installer, $signature)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Missing signed desktop release artifact: $path"
    }
}

function Get-SignedArtifactEvidence {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    $authenticode = Get-AuthenticodeSignature -LiteralPath $Path
    if ($authenticode.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        throw "Authenticode verification failed for $Path`: $($authenticode.Status) $($authenticode.StatusMessage)"
    }
    if ($null -eq $authenticode.SignerCertificate) {
        throw "Authenticode signer certificate is missing for $Path"
    }
    if ($null -eq $authenticode.TimeStamperCertificate) {
        throw "Authenticode RFC 3161 timestamp is missing for $Path"
    }

    return [ordered]@{
        file = Split-Path -Leaf $Path
        sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
        signature_status = [string]$authenticode.Status
        signer = [ordered]@{
            subject = $authenticode.SignerCertificate.Subject
            thumbprint = $authenticode.SignerCertificate.Thumbprint
            not_after = $authenticode.SignerCertificate.NotAfter.ToUniversalTime().ToString("o")
        }
        timestamp = [ordered]@{
            subject = $authenticode.TimeStamperCertificate.Subject
            thumbprint = $authenticode.TimeStamperCertificate.Thumbprint
            not_after = $authenticode.TimeStamperCertificate.NotAfter.ToUniversalTime().ToString("o")
        }
    }
}

$applicationEvidence = Get-SignedArtifactEvidence -Path $application
$installerEvidence = Get-SignedArtifactEvidence -Path $installer

$stage = Join-Path $OutputRoot $version
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($path in @($installer, $signature)) {
    Copy-Item -LiteralPath $path -Destination (Join-Path $stage (Split-Path -Leaf $path)) -Force
}

$publicBase = "https://updates.alicerealm.com/desktop/windows/$version"
$signatureValue = (Get-Content -Raw -LiteralPath $signature).Trim()
if ([string]::IsNullOrWhiteSpace($signatureValue)) { throw "Updater signature is empty" }
$platform = [ordered]@{
    url = "$publicBase/$installerName"
    signature = $signatureValue
}
$manifest = [ordered]@{
    version = $version
    notes = $ReleaseNotes
    pub_date = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
    platforms = [ordered]@{
        "windows-x86_64-nsis" = $platform
        "windows-x86_64" = $platform
    }
}
$manifestPath = Join-Path $stage "latest.json"
[IO.File]::WriteAllText(
    $manifestPath,
    ($manifest | ConvertTo-Json -Depth 6),
    [Text.UTF8Encoding]::new($false)
)
[IO.File]::WriteAllText(
    (Join-Path $stage "version.txt"),
    "$version`n",
    [Text.Encoding]::ASCII
)
$releaseEvidence = [ordered]@{
    version = $version
    generated_at = [DateTimeOffset]::UtcNow.ToString("o")
    artifacts = [ordered]@{
        application = $applicationEvidence
        installer = $installerEvidence
    }
}
[IO.File]::WriteAllText(
    (Join-Path $stage "release-evidence.json"),
    ($releaseEvidence | ConvertTo-Json -Depth 8),
    [Text.UTF8Encoding]::new($false)
)

[PSCustomObject]@{
    Version = $version
    Stage = $stage
    Installer = $installerName
    InstallerSHA256 = $installerEvidence.sha256
    Signature = "$installerName.sig"
    Evidence = "release-evidence.json"
}
