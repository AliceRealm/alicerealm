[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InstallerPath,
    [ValidateRange(5, 120)]
    [int]$TimeoutSeconds = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$installer = (Resolve-Path -LiteralPath $InstallerPath).Path
if ([IO.Path]::GetExtension($installer) -ne '.exe') {
    throw "Expected an NSIS .exe installer, got: $installer"
}

$uninstallRoots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
)
$protocolRoot = 'Registry::HKEY_CURRENT_USER\Software\Classes\alicerealm'
$startMenuShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\AliceRealm.lnk'
$legacyStartMenuShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\AliceRealm\AliceRealm.lnk'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AliceRealmWindowProbe
{
    private delegate bool EnumWindowsProc(IntPtr handle, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr handle, StringBuilder text, int maximum);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr handle);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr handle);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);

    public static string DescribeWindows(int processId)
    {
        StringBuilder summary = new StringBuilder();
        EnumWindows(delegate(IntPtr handle, IntPtr parameter)
        {
            uint owner;
            GetWindowThreadProcessId(handle, out owner);
            if (owner != (uint)processId)
            {
                return true;
            }
            StringBuilder text = new StringBuilder(512);
            GetWindowText(handle, text, text.Capacity);
            summary.AppendFormat(
                "HWND={0} Vis={1} Iconic={2} Title=[{3}]; ",
                handle.ToInt64(),
                IsWindowVisible(handle),
                IsIconic(handle),
                text.ToString()
            );
            return true;
        }, IntPtr.Zero);
        return summary.ToString();
    }

    public static IntPtr FindVisibleWindow(int processId, string title)
    {
        IntPtr match = IntPtr.Zero;
        EnumWindows(delegate(IntPtr handle, IntPtr parameter)
        {
            uint owner;
            GetWindowThreadProcessId(handle, out owner);
            if (owner != (uint)processId || !IsWindowVisible(handle))
            {
                return true;
            }
            StringBuilder text = new StringBuilder(512);
            GetWindowText(handle, text, text.Capacity);
            if (String.Equals(text.ToString(), title, StringComparison.Ordinal))
            {
                match = handle;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return match;
    }

    public static bool CloseWindow(IntPtr handle)
    {
        return handle != IntPtr.Zero && PostMessage(handle, 0x0010, IntPtr.Zero, IntPtr.Zero);
    }
}
'@

function Get-PropertyValue {
    param(
        [Parameter(Mandatory = $true)]$InputObject,
        [Parameter(Mandatory = $true)][string]$Name
    )

    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property -or $null -eq $property.Value) {
        return ''
    }
    return [string]$property.Value
}

function Get-AliceRealmUninstallEntry {
    foreach ($root in $uninstallRoots) {
        if (-not (Test-Path -LiteralPath $root)) {
            continue
        }
        foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue) {
            $entry = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
            $displayName = if ($null -eq $entry) { '' } else { Get-PropertyValue -InputObject $entry -Name 'DisplayName' }
            if ($null -ne $entry -and (
                $displayName -eq 'AliceRealm' -or
                $key.PSChildName -eq 'com.alicerealm.desktop'
            )) {
                return $entry
            }
        }
    }
    return $null
}

function Wait-Until {
    param(
        [Parameter(Mandatory = $true)]
        [scriptblock]$Condition,
        [Parameter(Mandatory = $true)]
        [string]$FailureMessage
    )

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        $value = & $Condition
        if ($value) {
            return $value
        }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    throw $FailureMessage
}

function Invoke-CheckedProcess {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [string[]]$ArgumentList = @()
    )

    $process = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru -Wait
    if ($process.ExitCode -ne 0) {
        throw "$FilePath exited with code $($process.ExitCode)"
    }
}

function Get-CommandExecutable {
    param([Parameter(Mandatory = $true)][string]$CommandLine)

    $value = $CommandLine.Trim()
    if ($value.StartsWith('"')) {
        $closingQuote = $value.IndexOf('"', 1)
        if ($closingQuote -lt 2) {
            throw "Invalid quoted command line: $CommandLine"
        }
        return $value.Substring(1, $closingQuote - 1)
    }
    return ($value -split '\s+', 2)[0]
}

function Get-InstalledExecutable {
    param([Parameter(Mandatory = $true)]$UninstallEntry)

    $candidates = @()
    $installLocation = (Get-PropertyValue -InputObject $UninstallEntry -Name 'InstallLocation').Trim('"')
    $displayIcon = Get-PropertyValue -InputObject $UninstallEntry -Name 'DisplayIcon'
    if (-not [string]::IsNullOrWhiteSpace($installLocation)) {
        $candidates += Join-Path $installLocation 'alicerealm-desktop.exe'
    }
    if (-not [string]::IsNullOrWhiteSpace($displayIcon)) {
        $candidates += ($displayIcon -replace ',\d+$', '').Trim('"')
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    throw 'The AliceRealm uninstall registration does not point to an installed application.'
}

function Assert-InstallerRegistration {
    param([Parameter(Mandatory = $true)][string]$ExecutablePath)

    $commandKey = Join-Path $protocolRoot 'shell\open\command'
    if (-not (Test-Path -LiteralPath $commandKey)) {
        throw 'The installer did not register the alicerealm:// protocol.'
    }
    $protocolCommand = [string](Get-Item -LiteralPath $commandKey).GetValue('')
    if ($protocolCommand.IndexOf($ExecutablePath, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        throw "The alicerealm:// protocol does not point to $ExecutablePath."
    }
    if (-not (Test-Path -LiteralPath $startMenuShortcut -PathType Leaf)) {
        throw 'The installer did not create the AliceRealm Start menu shortcut.'
    }
    if (Test-Path -LiteralPath $legacyStartMenuShortcut) {
        throw 'The installer left the nested legacy AliceRealm shortcut in place.'
    }
}

function Get-ApplicationProcesses {
    param([Parameter(Mandatory = $true)][string]$ExecutablePath)

    $name = [IO.Path]::GetFileNameWithoutExtension($ExecutablePath)
    return @(
        Get-Process -Name $name -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -eq $ExecutablePath }
    )
}

function Stop-ApplicationProcesses {
    param([string]$ExecutablePath)

    if ([string]::IsNullOrWhiteSpace($ExecutablePath)) {
        return
    }
    Get-ApplicationProcesses -ExecutablePath $ExecutablePath |
        Stop-Process -Force -ErrorAction SilentlyContinue
}

function Assert-ApplicationLaunchAndSingleton {
    param([Parameter(Mandatory = $true)][string]$ExecutablePath)

    $first = Start-Process -FilePath $ExecutablePath -PassThru
    Start-Sleep -Seconds 3
    if ($first.HasExited) {
        throw "AliceRealm exited during first startup with code $($first.ExitCode)."
    }
    $running = @(Get-ApplicationProcesses -ExecutablePath $ExecutablePath)
    if ($running.Count -ne 1) {
        throw "Expected one AliceRealm process after first startup, found $($running.Count)."
    }

    $second = Start-Process -FilePath $ExecutablePath -PassThru
    if (-not $second.WaitForExit($TimeoutSeconds * 1000)) {
        Stop-Process -Id $second.Id -Force -ErrorAction SilentlyContinue
        throw 'A second AliceRealm invocation did not hand off to the existing instance.'
    }
    if ($second.ExitCode -ne 0) {
        throw "The second AliceRealm invocation exited with code $($second.ExitCode)."
    }
    Start-Sleep -Seconds 2
    $running = @(Get-ApplicationProcesses -ExecutablePath $ExecutablePath)
    if ($running.Count -ne 1) {
        throw "Expected one AliceRealm process after the second invocation, found $($running.Count)."
    }
}

function Get-VisibleMainWindow {
    param([Parameter(Mandatory = $true)][string]$ExecutablePath)

    foreach ($process in Get-ApplicationProcesses -ExecutablePath $ExecutablePath) {
        $handle = [AliceRealmWindowProbe]::FindVisibleWindow($process.Id, 'AliceRealm')
        if ($handle -ne [IntPtr]::Zero) {
            return [PSCustomObject]@{ Process = $process; Handle = $handle }
        }
    }
    return $null
}

function Assert-TrayRecoveryAndProcessRestart {
    param([Parameter(Mandatory = $true)][string]$ExecutablePath)

    $window = Wait-Until -FailureMessage 'AliceRealm did not show its installed main window.' -Condition {
        Get-VisibleMainWindow -ExecutablePath $ExecutablePath
    }
    if (-not [AliceRealmWindowProbe]::CloseWindow($window.Handle)) {
        throw 'Could not request that the AliceRealm main window close to the tray.'
    }
    Wait-Until -FailureMessage 'AliceRealm main window remained visible after close.' -Condition {
        $null -eq (Get-VisibleMainWindow -ExecutablePath $ExecutablePath)
    } | Out-Null
    $running = @(Get-ApplicationProcesses -ExecutablePath $ExecutablePath)
    if ($running.Count -ne 1) {
        throw "Closing the main window did not preserve exactly one tray process; found $($running.Count)."
    }

    $restoreStopwatch = [Diagnostics.Stopwatch]::StartNew()
    $restore = Start-Process -FilePath $ExecutablePath -PassThru
    if (-not $restore.WaitForExit($TimeoutSeconds * 1000)) {
        Stop-Process -Id $restore.Id -Force -ErrorAction SilentlyContinue
        throw 'The tray restore invocation did not hand off to the existing process.'
    }
    $restoreElapsedMs = $restoreStopwatch.ElapsedMilliseconds
    if ($restore.ExitCode -ne 0) {
        throw "The tray restore invocation exited with code $($restore.ExitCode)."
    }
    try {
        Wait-Until -FailureMessage 'A second invocation did not restore the hidden AliceRealm main window.' -Condition {
            Get-VisibleMainWindow -ExecutablePath $ExecutablePath
        } | Out-Null
    }
    catch {
        Write-Warning "Tray restore handoff elapsed ${restoreElapsedMs}ms (exit code $($restore.ExitCode))."
        foreach ($process in Get-ApplicationProcesses -ExecutablePath $ExecutablePath) {
            $desc = [AliceRealmWindowProbe]::DescribeWindows($process.Id)
            Write-Warning "PID=$($process.Id) windows: $desc"
        }
        throw
    }
    $running = @(Get-ApplicationProcesses -ExecutablePath $ExecutablePath)
    if ($running.Count -ne 1) {
        throw "Tray restoration left $($running.Count) AliceRealm processes."
    }

    Stop-ApplicationProcesses -ExecutablePath $ExecutablePath
    Wait-Until -FailureMessage 'AliceRealm did not stop after the simulated process crash.' -Condition {
        @(Get-ApplicationProcesses -ExecutablePath $ExecutablePath).Count -eq 0
    } | Out-Null
    $restarted = Start-Process -FilePath $ExecutablePath -PassThru
    Wait-Until -FailureMessage 'AliceRealm did not restart after the simulated process crash.' -Condition {
        -not $restarted.HasExited -and $null -ne (Get-VisibleMainWindow -ExecutablePath $ExecutablePath)
    } | Out-Null
    $running = @(Get-ApplicationProcesses -ExecutablePath $ExecutablePath)
    if ($running.Count -ne 1) {
        throw "Crash recovery started $($running.Count) AliceRealm processes."
    }
}

if ($null -ne (Get-AliceRealmUninstallEntry)) {
    throw 'AliceRealm is already installed on this runner; refusing to mutate an existing installation.'
}
if ((Test-Path -LiteralPath $protocolRoot) -or (Test-Path -LiteralPath $startMenuShortcut)) {
    throw 'AliceRealm shell registration already exists on this runner; refusing to overwrite it.'
}

$installedExecutable = ''
$uninstaller = ''
$completed = $false
try {
    Write-Host 'Installing the unsigned CI package.'
    Invoke-CheckedProcess -FilePath $installer -ArgumentList @('/S')
    $entry = Wait-Until -FailureMessage 'AliceRealm did not register an uninstaller after installation.' -Condition {
        Get-AliceRealmUninstallEntry
    }
    $installedExecutable = Get-InstalledExecutable -UninstallEntry $entry
    $uninstallCommand = Get-PropertyValue -InputObject $entry -Name 'UninstallString'
    if ([string]::IsNullOrWhiteSpace($uninstallCommand)) {
        throw 'AliceRealm did not register an uninstall command.'
    }
    $uninstaller = Get-CommandExecutable -CommandLine $uninstallCommand
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        throw "Registered AliceRealm uninstaller is missing: $uninstaller"
    }
    Assert-InstallerRegistration -ExecutablePath $installedExecutable

    Write-Host 'Checking first startup and single-instance handoff.'
    Assert-ApplicationLaunchAndSingleton -ExecutablePath $installedExecutable
    Write-Host 'Checking tray close, singleton window restore, and process restart.'
    Assert-TrayRecoveryAndProcessRestart -ExecutablePath $installedExecutable
    Stop-ApplicationProcesses -ExecutablePath $installedExecutable

    Write-Host 'Checking an in-place overlay installation.'
    Invoke-CheckedProcess -FilePath $installer -ArgumentList @('/S')
    $entry = Wait-Until -FailureMessage 'AliceRealm lost its uninstall registration after overlay installation.' -Condition {
        Get-AliceRealmUninstallEntry
    }
    $overlayExecutable = Get-InstalledExecutable -UninstallEntry $entry
    if ($overlayExecutable -ne $installedExecutable) {
        throw "Overlay installation changed the executable path from $installedExecutable to $overlayExecutable."
    }
    Assert-InstallerRegistration -ExecutablePath $installedExecutable
    Assert-ApplicationLaunchAndSingleton -ExecutablePath $installedExecutable
    Stop-ApplicationProcesses -ExecutablePath $installedExecutable

    Write-Host 'Uninstalling the CI package.'
    Invoke-CheckedProcess -FilePath $uninstaller -ArgumentList @('/S')
    Wait-Until -FailureMessage 'AliceRealm uninstall registration remained after uninstall.' -Condition {
        $null -eq (Get-AliceRealmUninstallEntry)
    } | Out-Null
    Wait-Until -FailureMessage 'AliceRealm executable remained after uninstall.' -Condition {
        -not (Test-Path -LiteralPath $installedExecutable)
    } | Out-Null
    Wait-Until -FailureMessage 'AliceRealm shell registration remained after uninstall.' -Condition {
        -not (Test-Path -LiteralPath $protocolRoot) -and
        -not (Test-Path -LiteralPath $startMenuShortcut)
    } | Out-Null
    $completed = $true
    Write-Host 'PASS: install, first startup, singleton, tray recovery, process restart, overlay install, and uninstall.'
}
finally {
    Stop-ApplicationProcesses -ExecutablePath $installedExecutable
    if (-not $completed -and -not [string]::IsNullOrWhiteSpace($uninstaller) -and (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        try {
            Invoke-CheckedProcess -FilePath $uninstaller -ArgumentList @('/S')
        }
        catch {
            Write-Warning "Cleanup uninstall failed: $($_.Exception.Message)"
        }
    }
}
