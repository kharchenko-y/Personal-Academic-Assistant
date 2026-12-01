# CI-only provider-free Windows Task Scheduler duplicate trigger proof.
# Touches ONLY the exact ACQ-2B synthetic task. No production task actions.
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'acq2b_ci_only'
}
if ($env:JARVIS_OPERATION_MODE -ne 'halt' -or $env:JARVIS_ALLOW_NETWORK -ne 'false') {
    throw 'acq2b_unsafe_environment'
}
$taskName='Jarvis ACQ2B Synthetic Lifecycle'
$taskPath='\'
$repoRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$worker=[IO.Path]::GetFullPath((Join-Path $repoRoot 'jarvis-core\src\cli\scheduled-acquisition-windows-worker.js'))
$root=Join-Path $env:TEMP 'jarvis-acq2b-default'
$manage=Join-Path $PSScriptRoot 'manage-synthetic-task.ps1'
$verified = & $manage -Mode Inspect | ConvertFrom-Json
if ($null -eq $verified -or $verified.status -ne 'verified') { throw 'acq2b_task_not_verified' }
if (-not (Test-Path -LiteralPath $root)) { [void](New-Item -ItemType Directory -Path $root -Force) }
function Get-Receipts {
    return @(Get-ChildItem -LiteralPath $root -Filter 'receipt-*.json' -File -ErrorAction SilentlyContinue)
}
$before=@(Get-Receipts).Count
Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
$lock=Join-Path $root 'scheduler-journal.json.scheduler-lock'
$ready=$false
for ($i=0;$i -lt 100;$i++) {
    if ((Test-Path -LiteralPath $lock) -and
      [string](Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath).State -eq 'Running') {
        $ready=$true;break
    }
    Start-Sleep -Milliseconds 100
}
if (-not $ready) { throw 'acq2b_scheduled_worker_not_active' }
# Windows IgnoreNew must prevent another OS task instance.
Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
# ACQ-2A must separately reject a manual/alternate wake during scheduled dispatch.
$manualOut=& (Get-Command node.exe -ErrorAction Stop).Source $worker --fixture-root $root --mode due
if ($LASTEXITCODE -ne 0) { throw 'acq2b_manual_loser_failed' }
$manual=$manualOut | ConvertFrom-Json
if ($manual.executorCalls -ne 0) { throw 'acq2b_manual_duplicate_dispatched' }
$done=$false
for ($i=0;$i -lt 160;$i++) {
    if ([string](Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath).State -ne 'Running' -and
        -not (Test-Path -LiteralPath $lock)) {
      $done=$true;break
    }
    Start-Sleep -Milliseconds 100
}
if (-not $done) { throw 'acq2b_synthetic_task_still_running' }
$after=@(Get-Receipts)
$new=$after | Sort-Object LastWriteTime -Descending | Select-Object -First ($after.Count-$before)
$newReceipts=@($new | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json })
$admitted=@($newReceipts | Where-Object { $_.executorCalls -eq 1 })
if ($after.Count-$before -ne 2 -or $admitted.Count -ne 1) {
    throw 'acq2b_os_duplicate_or_burst_detected'
}
[ordered]@{
 version='acq2b-ignore-new-proof-v1'
 status='verified'
 taskName=$taskName
 scheduledDispatches=1
 manualLoserDispatches=0
 receiptsCreated=2
 providerCalls=0
 productionTasksTouched=0
} | ConvertTo-Json -Compress
