<#
SDR-1 status (read-only). Shows the last refresh receipt, guards and the scheduled task.
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sdr1\status.ps1 [-DbPath <world-state.sqlite>] [-StateDir <dir>]
Without -StateDir: %LOCALAPPDATA%\Jarvis\sdr1-refresh (release-folder layout) when it exists,
otherwise data\sdr1-refresh in this checkout.
Prints no credentials and no provider content.
#>
[CmdletBinding()]
param(
  [string]$DbPath = "",
  [string]$StateDir = "",
  [string]$TaskName = "Jarvis SDR-1 Academic Refresh"
)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$releaseState = Join-Path $env:LOCALAPPDATA "Jarvis\sdr1-refresh"
$state = $(if ($StateDir) { $StateDir } elseif (Test-Path -LiteralPath $releaseState -PathType Container) { $releaseState } else { Join-Path $repo "data\sdr1-refresh" })

function Line($label, $value) { "{0,-24} {1}" -f $label, $value }

Line "State dir" $state
Line "Kill switch (STOP)" $(if (Test-Path (Join-Path $state "STOP")) { "PRESENT - refresh paused" } else { "absent" })
Line "Recovery latch" $(if (Test-Path (Join-Path $state "RECOVERY_REQUIRED")) { "PRESENT - refresh blocked until recovery" } else { "absent" })
Line "Moodle identity pinned" (Test-Path (Join-Path $state "moodle-identity.json"))

$grantPath = Join-Path $state "grant.json"
if (Test-Path $grantPath) {
  try {
    $g = Get-Content -Raw $grantPath | ConvertFrom-Json
    $left = ([DateTime]::Parse($g.expiresAt).ToUniversalTime() - [DateTime]::UtcNow)
    Line "Grant" ("sources: {0}; expires {1} ({2:N1} days left)" -f ($g.allowedSources -join ","), $g.expiresAt, $left.TotalDays)
  } catch { Line "Grant" "UNREADABLE" }
} else { Line "Grant" "MISSING - refresh refused" }

$latest = Join-Path $state "latest-receipt.json"
if (Test-Path $latest) {
  $r = Get-Content -Raw $latest | ConvertFrom-Json
  Line "Last run (UTC)" $r.startedAtUtc
  Line "Last status" ("{0}{1}" -f $r.status, $(if ($r.stopReason) { " ($($r.stopReason))" } else { "" }))
  if ($r.warnings -and $r.warnings.Count) { Line "Warnings" ($r.warnings -join ", ") }
  if ($r.excludedSources -and $r.excludedSources.Count) { Line "Skipped sources" (($r.excludedSources | ForEach-Object { "$($_.source) ($($_.reason))" }) -join ", ") }
  if ($r.outcomes) { Line "Outcomes" (($r.outcomes | ForEach-Object { "$($_.source)=$($_.status)" }) -join " ") }
  if ($r.freshnessAfter) {
    if ($r.freshnessAfter.moodle -and $r.freshnessAfter.moodle -ne "not_granted") {
      $states = $r.freshnessAfter.moodle.PSObject.Properties | ForEach-Object { $_.Value } | Group-Object | ForEach-Object { "$($_.Name)=$($_.Count)" }
      Line "Moodle after run" ($states -join " ")
    }
    if ($r.freshnessAfter.calendar -and $r.freshnessAfter.calendar -ne "not_granted") {
      Line "Calendar after run" ("registry={0} occurrences={1}" -f $r.freshnessAfter.calendar.registry, $r.freshnessAfter.calendar.occurrences)
    }
    if ($r.freshnessAfter.gmail -and $r.freshnessAfter.gmail -ne "not_granted") { Line "Gmail after run" $r.freshnessAfter.gmail }
  }
} else { Line "Last run" "none yet" }

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Line "Task" ("{0}; next {1}; last result {2}" -f $task.State, $info.NextRunTime, $info.LastTaskResult)
} else { Line "Task" "not registered" }

if ($DbPath) {
  $access = "$DbPath.acq-access"
  $residue = (Test-Path (Join-Path $access "owner.json")) -or (Test-Path (Join-Path $access "publication.json"))
  Line "World State residue" $(if ($residue) { "PRESENT - readers blocked, recovery needed" } else { "none" })
}
