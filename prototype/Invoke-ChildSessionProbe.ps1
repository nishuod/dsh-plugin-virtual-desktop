[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Evidence,
    [switch]$RunInput,
    [switch]$TemporaryStartup,
    [ValidateSet('foreground','background','mixed')]
    [string]$Delivery = 'foreground'
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$viewerExe = Join-Path $PSScriptRoot 'ChildSessionHost/bin/Release/net8.0-windows/ChildSessionHost.exe'
$probe = Join-Path $PSScriptRoot 'session-probe/probe.mjs'
$bootstrap = Join-Path $PSScriptRoot 'session-probe/startup-bootstrap.mjs'
$observer = Join-Path $PSScriptRoot 'isolation-monitor/observe.mjs'
$fixture = Join-Path $project 'tests/fixtures/dsh-desktop-fixture.exe'
if (-not (Test-Path -LiteralPath $viewerExe -PathType Leaf)) {
    throw 'Build ChildSessionHost in Release first.'
}
if ($RunInput) {
    foreach ($file in @($probe, $observer, $fixture)) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing test component: $file" }
    }
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
}
if ($TemporaryStartup -and (-not $RunInput -or -not (Test-Path -LiteralPath $bootstrap -PathType Leaf))) {
    throw 'TemporaryStartup requires the input probe and startup bootstrap.'
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PrototypeWts {
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSGetChildSessionId(out uint id);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSIsChildSessionsEnabled(out bool enabled);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSQuerySessionInformationW(
        IntPtr server, uint id, int field, out IntPtr buffer, out uint bytes);
    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr buffer);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSLogoffSession(IntPtr server, uint id, bool wait);
    public static bool IsActive(uint id) {
        IntPtr buffer;
        uint bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, id, 8, out buffer, out bytes)) return false;
        try { return bytes >= 4 && Marshal.ReadInt32(buffer) == 0; }
        finally { WTSFreeMemory(buffer); }
    }
}
'@

function Get-ChildSessionId {
    $id = [uint32]0
    if ([PrototypeWts]::WTSGetChildSessionId([ref]$id)) {
        if ($id -ne [uint32]::MaxValue) { return $id }
        return $null
    }
    $win32Error = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($win32Error -eq 1168 -and $id -eq [uint32]::MaxValue) { return $null }
    throw "Unable to identify the child session (Win32 $win32Error)."
}

function Read-Json([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) }
        catch { return $null }
    }
}

function Quote-Path([string]$Path) {
    return '"' + $Path + '"'
}

function Close-OwnedProcess($Process) {
    if ($Process -and -not $Process.HasExited) {
        if (-not $Process.CloseMainWindow() -or -not $Process.WaitForExit(10000)) {
            $Process.Kill()
            [void]$Process.WaitForExit(5000)
        }
    }
}

$parent = (Get-Process -Id $PID).SessionId
$enabled = $false
if ($parent -le 0 -or -not [PrototypeWts]::IsActive($parent)) { throw 'Use an active interactive Windows session.' }
if (-not [PrototypeWts]::WTSIsChildSessionsEnabled([ref]$enabled) -or -not $enabled) {
    throw 'Windows Child Sessions are unavailable or disabled.'
}
if ($null -ne (Get-ChildSessionId)) { throw 'An existing child session is already present.' }

$Evidence = [IO.Path]::GetFullPath($Evidence).TrimEnd('\')
if (Test-Path -LiteralPath $Evidence) { throw 'Choose a new evidence directory for each run.' }
[void][IO.Directory]::CreateDirectory($Evidence)
$statusFile = Join-Path $Evidence 'viewer-status.json'
$readyFile = Join-Path $Evidence 'host-ready.json'
$stopFile = Join-Path $Evidence 'host-stop.json'
$observation = Join-Path $Evidence 'host-observation.json'
$receipt = Join-Path $Evidence 'session-probe.json'
$summary = [ordered]@{
    passed = $false
    mode = if ($RunInput) { 'fixture-input' } else { 'connection-only' }
    bootstrap = if ($TemporaryStartup) { 'temporary-startup-shortcut' } elseif ($RunInput) { 'task-scheduler' } else { $null }
    delivery = if ($RunInput) { $Delivery } else { $null }
    parentSessionId = $parent
    childSessionId = $null
    phase = 'connect'
    error = $null
    cleanupErrors = @()
}
$viewer = $sentinel = $monitor = $taskFolder = $registered = $startupLink = $null
$taskName = 'DSH-PiP-Probe-' + [guid]::NewGuid().ToString('N')

try {
    if ($TemporaryStartup) {
        [IO.File]::WriteAllText((Join-Path $Evidence 'probe-options.json'), (@{delivery=$delivery} | ConvertTo-Json -Compress))
        $startup = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
        if (-not $startup -or -not (Test-Path -LiteralPath $startup -PathType Container)) {
            throw 'The current user startup folder is unavailable.'
        }
        $startupLink = Join-Path $startup "$taskName.lnk"
        $shell = New-Object -ComObject 'WScript.Shell'
        $shortcut = $shell.CreateShortcut($startupLink)
        $shortcut.TargetPath = $viewerExe
        $shortcut.Arguments = @('--start-probe', (Quote-Path $node), (Quote-Path $bootstrap), $parent, (Quote-Path $Evidence)) -join ' '
        $shortcut.WorkingDirectory = $project
        $shortcut.WindowStyle = 7
        $shortcut.Save()
    }
    $viewer = Start-Process -FilePath $viewerExe -WindowStyle Normal -ArgumentList @(
        '--status-file', (Quote-Path $statusFile), '--logoff-on-close'
    ) -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(35)
    do {
        $status = Read-Json $statusFile
        if ($status.state -in @('error', 'disconnected', 'closed') -or $viewer.HasExited) {
            throw "Viewer could not connect: $($status | ConvertTo-Json -Compress)"
        }
        if ($status.state -eq 'logged_in') { break }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($status.state -ne 'logged_in') { throw 'Timed out waiting for the child session login event.' }
    $child = Get-ChildSessionId
    if ($status.parentSessionId -ne $parent -or $null -eq $child -or $child -le 0 -or
        $child -eq $parent -or $status.childSessionId -ne $child -or -not [PrototypeWts]::IsActive($child)) {
        throw 'The viewer and Windows did not agree on an active child session.'
    }
    $summary.childSessionId = $child
    [IO.File]::Copy($statusFile, (Join-Path $Evidence 'viewer-connected.json'))

    if ($RunInput) {
        if ($TemporaryStartup) {
            $summary.phase = 'child-bootstrap'
            $childReadyFile = Join-Path $Evidence 'child-ready.json'
            $deadline = [DateTime]::UtcNow.AddSeconds(75)
            do {
                $childReady = Read-Json $childReadyFile
                if ($childReady -or (Read-Json $receipt) -or (Read-Json (Join-Path $Evidence 'bootstrap-error.json'))) { break }
                Start-Sleep -Milliseconds 100
            } while ([DateTime]::UtcNow -lt $deadline)
            [IO.File]::Delete($startupLink)
            $startupLink = $null
            $childProcess = if ($childReady.pid -gt 0) { Get-Process -Id $childReady.pid -ErrorAction SilentlyContinue }
            if (-not $childReady -or $childReady.hostSessionId -ne $parent -or
                $childReady.observedSessionId -ne $child -or $childProcess.SessionId -ne $child) {
                $details = (Read-Json $receipt).error
                throw "The startup probe did not report readiness in the verified child session. $details"
            }
        }

        $summary.phase = 'observe-host'
        $sentinelDir = [IO.Directory]::CreateDirectory((Join-Path $Evidence 'host-fixture'))
        $sentinelExe = Join-Path $sentinelDir.FullName 'dsh-desktop-fixture.exe'
        [IO.File]::Copy($fixture, $sentinelExe)
        $sentinel = Start-Process -FilePath $sentinelExe -WindowStyle Normal -PassThru
        if ($sentinel.SessionId -ne $parent) { throw 'The host fixture launched in the wrong session.' }
        $hostState = Join-Path $sentinelDir.FullName 'fixture-state.json'
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        do {
            $fixtureState = Read-Json $hostState
            if ($fixtureState -or $sentinel.HasExited) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($fixtureState.pid -ne $sentinel.Id) { throw 'The host fixture did not report its expected process ID.' }
        $monitor = Start-Process -FilePath $node -WindowStyle Hidden -PassThru -ArgumentList @(
            (Quote-Path $observer), '--host-fixture', (Quote-Path $hostState),
            '--ready-file', (Quote-Path $readyFile), '--stop-file', (Quote-Path $stopFile),
            '--output', (Quote-Path $observation)
        )
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        do {
            $ready = Read-Json $readyFile
            if ($ready -or $monitor.HasExited) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if (-not $ready -or $ready.hostSessionId -ne $parent -or $ready.childSessionId -ne $child) {
            $details = (Read-Json $observation).failures -join ' '
            throw "The host observer did not arm. $details"
        }

        $summary.phase = 'start-child-probe'
        if ((Get-ChildSessionId) -ne $child -or -not [PrototypeWts]::IsActive($child)) {
            throw 'The child session changed before the test could start.'
        }
        if ($TemporaryStartup) {
            [IO.File]::WriteAllText((Join-Path $Evidence 'child-start.json'), '{}')
        } else {
            $scheduler = New-Object -ComObject 'Schedule.Service'
            $scheduler.Connect()
            $taskFolder = $scheduler.GetFolder('\')
            $definition = $scheduler.NewTask(0)
            $definition.RegistrationInfo.Description = 'Temporary DSH child-session fixture test. Removed after the probe.'
            $definition.Settings.AllowDemandStart = $true
            $definition.Settings.ExecutionTimeLimit = 'PT2M'
            $definition.Settings.DisallowStartIfOnBatteries = $false
            $definition.Settings.StopIfGoingOnBatteries = $false
            $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
            $definition.Principal.UserId = $account
            $definition.Principal.LogonType = 3 # TASK_LOGON_INTERACTIVE_TOKEN
            $definition.Principal.RunLevel = 0 # TASK_RUNLEVEL_LUA
            $action = $definition.Actions.Create(0)
            $action.Path = $node
            $action.WorkingDirectory = $project
            $action.Arguments = @(
                (Quote-Path $probe), '--host-session', $parent, '--child-session', $child,
                '--evidence', (Quote-Path $Evidence), '--delivery', $delivery
            ) -join ' '
            $registered = $taskFolder.RegisterTaskDefinition($taskName, $definition, 2, $account, $null, 3, $null)
            [void]$registered.RunEx($null, 4, [int]$child, $null) # TASK_RUN_USE_SESSION_ID
        }

        $summary.phase = 'validate-input'
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        do {
            $result = Read-Json $receipt
            if ($result) { break }
            if ($monitor.HasExited -or (Get-ChildSessionId) -ne $child -or -not [PrototypeWts]::IsActive($child)) {
                throw 'The observer or child session ended before the probe produced a receipt.'
            }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if (-not $result) { throw "Child probe produced no receipt. Task Scheduler result: $($registered.LastTaskResult)." }
        [IO.File]::WriteAllText($stopFile, '{}')
        if (-not $result.passed) { throw "Child probe failed: $($result.error)" }
        if (-not $monitor.WaitForExit(5000) -or $monitor.ExitCode -ne 0) {
            throw 'The host isolation observer reported a failure.'
        }
        $observed = Read-Json $observation
        if (-not $observed.passed -or $observed.schemaVersion -ne 1 -or
            $observed.hostSessionId -ne $parent -or $observed.childSessionId -ne $child -or
            -not $observed.fixtureUnchanged -or $observed.termination -ne 'stop-file' -or
            $observed.cursorChanges -ne 0 -or $observed.foregroundChanges -ne 0 -or $observed.invalidSamples -ne 0 -or
            $observed.samples -lt 2 -or $observed.maxSampleGapMs -gt 150) {
            throw 'The host observation did not establish input isolation.'
        }
        $verified = @($result.actions | Where-Object { $_.outcome -eq 'delivered' -and $_.verified })
        if ($result.schemaVersion -ne 1 -or $result.hostSessionId -ne $parent -or
            $result.expectedChildSessionId -ne $child -or $result.observedSessionId -ne $child -or
            $result.fixtureSessionId -ne $child -or $result.workerSessionId -ne $child -or $result.delivery -ne $delivery -or
            $result.startedAt -lt $observed.startedAt -or $result.endedAt -le $result.startedAt -or
            $result.endedAt -gt $observed.endedAt -or ($verified.type -join ',') -ne 'click,type,scroll') {
            throw 'The child receipt did not establish verified actions within the observation window.'
        }
    }
    $summary.passed = $true
    $summary.phase = 'complete'
} catch {
    $summary.error = $_.Exception.Message
} finally {
    if ($startupLink) {
        try { [IO.File]::Delete($startupLink) }
        catch { $summary.cleanupErrors += "Startup shortcut cleanup: $($_.Exception.Message)" }
    }
    if ($registered) {
        try { $registered.Stop(0) }
        catch { $summary.cleanupErrors += "Task stop: $($_.Exception.Message)" }
        try { $taskFolder.DeleteTask($taskName, 0) }
        catch { $summary.cleanupErrors += "Task deletion: $($_.Exception.Message)" }
    }
    if ($monitor -and -not $monitor.HasExited) {
        try {
            [IO.File]::WriteAllText($stopFile, '{}')
            if (-not $monitor.WaitForExit(3000)) { Close-OwnedProcess $monitor }
        } catch { $summary.cleanupErrors += "Observer cleanup: $($_.Exception.Message)" }
    }
    foreach ($process in @($sentinel, $viewer)) {
        try { Close-OwnedProcess $process }
        catch { $summary.cleanupErrors += $_.Exception.Message }
    }
    try {
        $lastStatus = Read-Json $statusFile
        if ($summary.childSessionId -and $lastStatus.state -eq 'logged_in' -and
            $lastStatus.processId -eq $viewer.Id -and $lastStatus.childSessionId -eq $summary.childSessionId -and
            (Get-ChildSessionId) -eq $summary.childSessionId) {
            # The viewer was terminated before its own verified child logoff completed.
            if (-not [PrototypeWts]::WTSLogoffSession([IntPtr]::Zero, $summary.childSessionId, $false)) {
                $summary.cleanupErrors += "Verified child logoff failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))."
            }
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(8)
        do {
            $summary.remainingChildSessionId = Get-ChildSessionId
            if ($null -eq $summary.remainingChildSessionId) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($null -ne $summary.remainingChildSessionId) {
            $summary.cleanupErrors += 'Windows still reports a child session after closing the viewer.'
        }
    } catch { $summary.cleanupErrors += $_.Exception.Message }
    if ($summary.cleanupErrors.Count -gt 0) { $summary.passed = $false }
    $json = $summary | ConvertTo-Json -Depth 5
    [IO.File]::WriteAllText((Join-Path $Evidence 'prototype-result.json'), $json)
    $json
}
if (-not $summary.passed) { exit 1 }
