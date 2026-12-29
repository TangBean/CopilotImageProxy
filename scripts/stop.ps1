[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runDirectory = Join-Path $projectRoot '.run'
$statePath = Join-Path $runDirectory 'service.json'
$binDirectory = Join-Path $projectRoot 'bin'
$lockHandle = $null
$manager = $null
. (Join-Path $PSScriptRoot 'service-state.ps1')

function Remove-StoppedState {
    if (-not (Test-Path -LiteralPath $statePath)) { return }
    & $nodePath $controlPath cleanup $statePath $state.runId $state.managerPid $state.managerStartTimeUtcTicks
    if ($LASTEXITCODE -ne 0) { throw 'Unable to clean up the stopped service state.' }
}

try {
    if (-not (Test-Path -LiteralPath $runDirectory -PathType Container)) { Write-Output 'No managed service is recorded.'; return }
    if ((Get-Item -LiteralPath $runDirectory).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing redirected .run directory.' }
    $lockHandle = [IO.File]::Open((Join-Path $runDirectory 'lifecycle.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $state = Read-ServiceState $statePath
    if ($null -eq $state) { Write-Output 'No managed service is recorded.'; return }
    $managerPath = [IO.Path]::GetFullPath([string]$state.managerPath)
    if (-not [string]::Equals([IO.Path]::GetDirectoryName($managerPath), $binDirectory, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($managerPath) -notmatch '^JobHost(?:\.[a-f0-9]{64})?\.exe$') { throw 'The recorded manager does not belong to this project.' }
    $nodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $controlPath = Join-Path $projectRoot 'src\control.mjs'
    $manager = Get-Process -Id ([int]$state.managerPid) -ErrorAction SilentlyContinue
    if ($null -eq $manager) {
        Remove-StoppedState
        Write-Output 'Manager already exited.'
        return
    }
    $null = $manager.Handle
    if ($manager.StartTime.ToUniversalTime().Ticks -ne [long]$state.managerStartTimeUtcTicks -or
        -not [string]::Equals($manager.Path, $managerPath, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The manager identity does not match; no process was stopped.'
    }
    & $nodePath $controlPath stop $statePath $state.runId $state.managerPid $state.managerStartTimeUtcTicks
    if ($LASTEXITCODE -ne 0) {
        # The retained handle pins this already-verified process instance.
        # Its exit closes the Job even when the control channel has failed.
        $manager.Refresh()
        if (-not $manager.HasExited) { $manager.Kill() }
    }
    if (-not $manager.WaitForExit(10000)) { throw 'The manager did not exit in time; state was retained.' }
    Remove-StoppedState
    Write-Output 'Stopped the managed proxy and copilot-api process group.'
} finally {
    if ($null -ne $manager) { $manager.Dispose() }
    if ($null -ne $lockHandle) { $lockHandle.Dispose() }
}
