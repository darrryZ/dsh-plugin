[CmdletBinding()]
param(
    [switch]$TestNudge,
    [string]$ConfigPath = '',
    [int]$ParentPid = 0
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $scriptDirectory = $PSScriptRoot
    if ([string]::IsNullOrWhiteSpace($scriptDirectory)) {
        $scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
    }
    $ConfigPath = Join-Path $scriptDirectory 'config.json'
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Config file not found: $ConfigPath"
}

$script:BaseDir = Split-Path -Parent $ConfigPath
$script:LogPath = Join-Path $script:BaseDir 'keep-awake.log'
$script:StatusPath = Join-Path $script:BaseDir 'status.json'
$script:StopFlag = Join-Path $script:BaseDir 'stop.flag'

$config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$pollSeconds = [Math]::Max(1, [int]$config.PollSeconds)
$idleThresholdSeconds = [Math]::Max(1, [int]$config.IdleThresholdSeconds)
$minActionIntervalSeconds = [Math]::Max(1, [int]$config.MinActionIntervalSeconds)
$onlyWhenOnAc = [bool]$config.OnlyWhenOnAc
$logEnabled = [bool]$config.LogEnabled
$logMaxBytes = [Math]::Max(65536, [long]$config.LogMaxBytes)

if (-not ('KeepAwake.Native' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace KeepAwake {
    public static class Native {
        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO {
            public uint cbSize;
            public uint dwTime;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SYSTEM_POWER_STATUS {
            public byte ACLineStatus;
            public byte BatteryFlag;
            public byte BatteryLifePercent;
            public byte SystemStatusFlag;
            public uint BatteryLifeTime;
            public uint BatteryFullLifeTime;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT {
            public int X;
            public int Y;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS status);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(
            uint dwFlags,
            [MarshalAs(UnmanagedType.Bool)] bool fInherit,
            uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern void mouse_event(
            uint dwFlags,
            int dx,
            int dy,
            uint dwData,
            UIntPtr dwExtraInfo);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);
    }
}
'@
}

$ES_CONTINUOUS = [uint32]2147483648
$ES_SYSTEM_REQUIRED = [uint32]0x00000001
$ES_ACTIVE = [uint32]($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
$MOUSEEVENTF_MOVE = [uint32]0x00000001

function Write-KaLog {
    param([string]$Message)
    if (-not $logEnabled) { return }
    try {
        if ((Test-Path -LiteralPath $script:LogPath) -and
            ((Get-Item -LiteralPath $script:LogPath).Length -ge $logMaxBytes)) {
            Move-Item -LiteralPath $script:LogPath -Destination "$($script:LogPath).old" -Force
        }
        $line = '{0:yyyy-MM-dd HH:mm:ss} | {1}' -f (Get-Date), $Message
        Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8
    } catch {
        # Logging must never stop the worker.
    }
}

function Get-PowerState {
    $power = New-Object 'KeepAwake.Native+SYSTEM_POWER_STATUS'
    if (-not [KeepAwake.Native]::GetSystemPowerStatus([ref]$power)) {
        throw "GetSystemPowerStatus failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
    }
    $raw = [int]$power.ACLineStatus
    return [pscustomobject]@{
        Known = ($raw -eq 0 -or $raw -eq 1)
        OnAc = ($raw -eq 1)
        Raw = $raw
    }
}

function Test-DesktopUnlocked {
    $handle = [KeepAwake.Native]::OpenInputDesktop(0, $false, 0x0001)
    if ($handle -eq [IntPtr]::Zero) {
        return $false
    }
    try {
        return $true
    } finally {
        [void][KeepAwake.Native]::CloseDesktop($handle)
    }
}

function Get-IdleSeconds {
    $info = New-Object 'KeepAwake.Native+LASTINPUTINFO'
    $info.cbSize = [uint32][Runtime.InteropServices.Marshal]::SizeOf([type]'KeepAwake.Native+LASTINPUTINFO')
    if (-not [KeepAwake.Native]::GetLastInputInfo([ref]$info)) {
        throw "GetLastInputInfo failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
    }
    $now = [uint32][Environment]::TickCount
    $elapsedMs = ([uint64]$now - [uint64]$info.dwTime) -band 0xFFFFFFFF
    return [Math]::Round($elapsedMs / 1000.0, 1)
}

function Invoke-MinimalNudge {
    $point = New-Object 'KeepAwake.Native+POINT'
    if (-not [KeepAwake.Native]::GetCursorPos([ref]$point)) {
        throw "GetCursorPos failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
    }

    # SM_XVIRTUALSCREEN=76, SM_CXVIRTUALSCREEN=78
    $left = [KeepAwake.Native]::GetSystemMetrics(76)
    $width = [KeepAwake.Native]::GetSystemMetrics(78)
    if ($width -le 1) {
        throw 'Unable to determine the virtual screen width.'
    }

    $dx = 1
    if ($point.X -ge ($left + $width - 1)) { $dx = -1 }

    [KeepAwake.Native]::mouse_event($MOUSEEVENTF_MOVE, $dx, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 80
    [KeepAwake.Native]::mouse_event($MOUSEEVENTF_MOVE, -$dx, 0, 0, [UIntPtr]::Zero)
}

if ($TestNudge) {
    $power = Get-PowerState
    $locked = -not (Test-DesktopUnlocked)
    $before = Get-IdleSeconds
    $result = [ordered]@{
        onAc = $power.OnAc
        powerKnown = $power.Known
        locked = $locked
        idleBeforeSeconds = $before
        nudged = $false
        idleAfterSeconds = $null
        error = $null
    }
    try {
        if (-not $power.Known -or -not $power.OnAc) { throw 'Test requires AC power.' }
        if ($locked) { throw 'Desktop is locked; refusing to send input.' }
        Invoke-MinimalNudge
        $result.nudged = $true
        Start-Sleep -Milliseconds 1000
        $result.idleAfterSeconds = Get-IdleSeconds
    } catch {
        $result.error = $_.Exception.Message
    }
    [pscustomobject]$result | ConvertTo-Json -Depth 3
    exit 0
}

function Write-KaStatus {
    param(
        [string]$Status,
        [bool]$OnAc,
        [bool]$Locked,
        [double]$IdleSeconds,
        [string]$LastError
    )
    $statusObject = [ordered]@{
        status = $Status
        updatedAt = (Get-Date).ToString('o')
        startedAt = $script:StartedAt
        pid = $PID
        onAc = $OnAc
        locked = $Locked
        idleSeconds = $IdleSeconds
        idleThresholdSeconds = $idleThresholdSeconds
        pollSeconds = $pollSeconds
        nudgeCount = $script:NudgeCount
        lastNudgeAt = $script:LastNudgeAtText
        lastIdleBeforeNudge = $script:LastIdleBeforeNudge
        lastError = $LastError
    }
    try {
        $json = $statusObject | ConvertTo-Json -Depth 3
        [IO.File]::WriteAllText(
            $script:StatusPath,
            $json,
            (New-Object System.Text.UTF8Encoding($false))
        )
    } catch {
        # A transient read lock on status.json must not stop the worker.
    }
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = New-Object System.Threading.Mutex($false, "Local\KeepAwake-User-$sid")
$hasHandle = $false
try {
    $hasHandle = $mutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
    $hasHandle = $true
}

if (-not $hasHandle) {
    Write-Output 'KeepAwake is already running for this user session.'
    $mutex.Dispose()
    exit 0
}

$script:StartedAt = (Get-Date).ToString('o')
$script:NudgeCount = 0
$script:LastNudgeAtText = ''
$script:LastIdleBeforeNudge = $null
$lastState = ''
$lastNudgeTime = [datetime]::MinValue
$lastErrorLogAt = [datetime]::MinValue
$lastLoggedError = ''

try {
    if (Test-Path -LiteralPath $script:StopFlag) {
        Remove-Item -LiteralPath $script:StopFlag -Force
    }
    Write-KaLog ("Started: pid={0}, poll={1}s, idleThreshold={2}s, onlyOnAc={3}" -f $PID, $pollSeconds, $idleThresholdSeconds, $onlyWhenOnAc)

    while ($true) {
        if ($ParentPid -gt 0) {
            $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
            if (-not $parent) {
                Write-KaLog ("Parent process {0} exited; stopping." -f $ParentPid)
                break
            }
        }
        if (Test-Path -LiteralPath $script:StopFlag) {
            Write-KaLog 'Stop flag detected.'
            break
        }

        $state = 'Unknown'
        $onAc = $false
        $locked = $false
        $idle = 0.0
        $lastError = ''

        try {
            $power = Get-PowerState
            $onAc = [bool]$power.OnAc
            $locked = -not (Test-DesktopUnlocked)
            $idle = Get-IdleSeconds
            $allowed = (-not $locked) -and ($onAc -or -not $onlyWhenOnAc)

            if ($allowed) {
                [void][KeepAwake.Native]::SetThreadExecutionState($ES_ACTIVE)
                $now = Get-Date
                $cooldownElapsed = (($now - $lastNudgeTime).TotalSeconds -ge $minActionIntervalSeconds)
                if ($idle -ge $idleThresholdSeconds -and $cooldownElapsed) {
                    $idleBefore = $idle
                    Invoke-MinimalNudge
                    $lastNudgeTime = Get-Date
                    $script:NudgeCount++
                    $script:LastNudgeAtText = $lastNudgeTime.ToString('yyyy-MM-dd HH:mm:ss')
                    $script:LastIdleBeforeNudge = $idleBefore
                    Write-KaLog ("Nudged: idleBefore={0}s, count={1}" -f $idleBefore, $script:NudgeCount)
                    Start-Sleep -Milliseconds 250
                    $idle = Get-IdleSeconds
                }
                $state = 'Active'
            } else {
                [void][KeepAwake.Native]::SetThreadExecutionState($ES_CONTINUOUS)
                if ($locked) {
                    $state = 'Locked'
                } elseif ($power.Known -and -not $onAc) {
                    $state = 'OnBattery'
                } else {
                    $state = 'PowerUnknown'
                }
            }
        } catch {
            $lastError = $_.Exception.Message
            [void][KeepAwake.Native]::SetThreadExecutionState($ES_CONTINUOUS)
            $state = 'Error'
            if ($lastError -ne $lastLoggedError -or
                ((Get-Date) - $lastErrorLogAt).TotalSeconds -ge 60) {
                Write-KaLog ("ERROR: {0}" -f $lastError)
                $lastLoggedError = $lastError
                $lastErrorLogAt = Get-Date
            }
        }

        if ($state -ne $lastState) {
            Write-KaLog ("State -> {0} (onAc={1}, locked={2}, idle={3}s)" -f $state, $onAc, $locked, $idle)
            $lastState = $state
        }

        Write-KaStatus -Status $state -OnAc $onAc -Locked $locked -IdleSeconds $idle -LastError $lastError
        Start-Sleep -Seconds $pollSeconds
    }
} finally {
    [void][KeepAwake.Native]::SetThreadExecutionState($ES_CONTINUOUS)
    Write-KaLog ("Stopped: pid={0}, nudges={1}" -f $PID, $script:NudgeCount)
    Write-KaStatus -Status 'Stopped' -OnAc $false -Locked $false -IdleSeconds 0 -LastError ''
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
}
