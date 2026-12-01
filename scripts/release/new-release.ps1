<#
H1.3: build an immutable Jarvis release folder from a commit on origin/main.

Default is a PREVIEW. -Build creates %LOCALAPPDATA%\Jarvis\releases\<yyyyMMdd>-<sha8>:
  1. refuses a commit that is not contained in origin/main;
  2. git archive of that commit into <name>.partial (tracked files only, .gitattributes applied);
  3. npm ci --offline --ignore-scripts (fails, never falls back to the network);
  4. npm run check under halt/offline;
  5. optional smoke test (-SmokeDbPath): verified COPY of the database, replay, reader answer;
     optional publication smoke (-PublicationSmoke, needs -SmokeDbPath): on that same copy, the
     release's owner CLI, SDR-1 publisher and published MCP reader in temporary publication roots
     (#191 runbook step 1; no source contact, nothing outside the temporary work directory);
  6. writes release.json and renames <name>.partial -> <name>.
Nothing that is running is changed; activation is activate-release.ps1.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release\new-release.ps1 [-Commit <sha>] [-SmokeDbPath <db>] [-Build]
     [-PublicationSmoke -PublicationCalendarMode bound|disabled [-PublicationCalendarAccount <a>]
      -PublicationGmailMode bound|disabled [-PublicationGmailAccount <a>] [-PublicationMoodleAccount <a>]
      [-PublicationGranted moodle,calendar]]
  The publication binding must be the MCP's own (its start script's modes and accounts); the modes
  have no defaults on purpose. -PublicationGranted is the SDR-1 grant's source list.
#>
[CmdletBinding()]
param(
  [string]$Commit = "origin/main",
  # Empty = this script's checkout. Resolved below: Windows PowerShell 5.1 leaves $PSScriptRoot
  # empty inside param() defaults.
  [string]$RepoRoot = "",
  [string]$ReleasesRoot = (Join-Path $env:LOCALAPPDATA "Jarvis\releases"),
  [string]$SmokeDbPath = "",
  [switch]$PublicationSmoke,
  [string]$PublicationMoodleAccount = "emokymai.vu.lt",
  [string]$PublicationCalendarMode = "",
  [string]$PublicationCalendarAccount = "",
  [string]$PublicationGmailMode = "",
  [string]$PublicationGmailAccount = "",
  [string]$PublicationGranted = "moodle,calendar",
  [switch]$Build
)
$ErrorActionPreference = "Stop"
if (-not $RepoRoot) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path }
if ($PublicationSmoke) {
  if (-not $SmokeDbPath) { throw "-PublicationSmoke needs -SmokeDbPath (it runs on the smoke test's verified copy)." }
  if (@("bound", "disabled") -notcontains $PublicationCalendarMode -or @("bound", "disabled") -notcontains $PublicationGmailMode) {
    throw "-PublicationSmoke needs -PublicationCalendarMode and -PublicationGmailMode (bound|disabled), as in the MCP start script."
  }
}

# Native tools write warnings to stderr. Under Windows PowerShell 5.1 with "Stop" a redirected
# stderr line becomes a terminating error and aborts the caller mid-run (an aborted smoke test
# can leave its World State read lease behind). Native calls therefore run under "Continue"
# and are judged by their exit code only.
function Invoke-Git([string[]]$GitArgs) {
  $ErrorActionPreference = "Continue"
  $out = & git -C $RepoRoot @GitArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs -join ' ') failed: $out" }
  return ($out | Out-String).Trim()
}

$sha = Invoke-Git @("rev-parse", "--verify", "$Commit^{commit}")
if ($sha -notmatch '^[0-9a-f]{40}$') { throw "Commit did not resolve to a full SHA." }
& git -C $RepoRoot merge-base --is-ancestor $sha origin/main
if ($LASTEXITCODE -ne 0) { throw "Commit $sha is not contained in origin/main; refusing to release it." }

$name = (Get-Date -Format "yyyyMMdd") + "-" + $sha.Substring(0, 8)
$final = Join-Path $ReleasesRoot $name
$partial = "$final.partial"
if (Test-Path -LiteralPath $final) { throw "Release $name already exists." }

[pscustomobject]@{
  mode     = $(if ($Build) { "build" } else { "preview_only" })
  commit   = $sha
  release  = $final
  smokeDb  = $(if ($SmokeDbPath) { $SmokeDbPath } else { "(none)" })
  publicationSmoke = $(if ($PublicationSmoke) { "calendar=$PublicationCalendarMode gmail=$PublicationGmailMode granted=$PublicationGranted" } else { "(none)" })
} | Format-List
if (-not $Build) {
  Write-Host "Preview only. Nothing was created. Re-run with -Build."
  return
}

if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Recurse -Force }
New-Item -ItemType Directory -Force -Path $partial | Out-Null
$zip = Join-Path ([System.IO.Path]::GetTempPath()) "jarvis-release-$($sha.Substring(0,8)).zip"
try {
  Invoke-Git @("archive", "--format=zip", "-o", $zip, $sha) | Out-Null
  Expand-Archive -LiteralPath $zip -DestinationPath $partial
} finally {
  if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
}

$env:JARVIS_OPERATION_MODE = "halt"
$env:JARVIS_ALLOW_NETWORK = "false"
Push-Location $partial
try {
  $ErrorActionPreference = "Continue"
  & npm.cmd ci --offline --ignore-scripts --no-audit --no-fund | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "npm ci --offline failed (local npm cache incomplete?)." }
  & npm.cmd run check | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "npm run check failed." }
  $smoke = $null
  $publicationSmokeResult = $null
  if ($SmokeDbPath) {
    $work = Join-Path ([System.IO.Path]::GetTempPath()) "jarvis-release-smoke-$($sha.Substring(0,8))"
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
    try {
      $line = & node.exe (Join-Path $partial "scripts\release\smoke-release.mjs") --db $SmokeDbPath --work $work 2>$null | Select-Object -Last 1
      $smoke = $line | ConvertFrom-Json
      if (-not $smoke.ok) { throw "Smoke test failed: $line" }
      if ($PublicationSmoke) {
        $pubArgs = @(
          (Join-Path $partial "scripts\release\smoke-publication.mjs"),
          "--copy", (Join-Path $work "smoke-copy.sqlite"), "--work", (Join-Path $work "publication"),
          "--moodle-account", $PublicationMoodleAccount,
          "--calendar-mode", $PublicationCalendarMode, "--gmail-mode", $PublicationGmailMode, "--granted", $PublicationGranted
        )
        if ($PublicationCalendarAccount) { $pubArgs += @("--calendar-account", $PublicationCalendarAccount) }
        if ($PublicationGmailAccount) { $pubArgs += @("--gmail-account", $PublicationGmailAccount) }
        $pubLine = & node.exe @pubArgs 2>$null | Select-Object -Last 1
        if ($LASTEXITCODE -ne 0) { throw "Publication smoke exited with code ${LASTEXITCODE}: $pubLine" }
        $publicationSmokeResult = $pubLine | ConvertFrom-Json
        if (-not $publicationSmokeResult.ok) { throw "Publication smoke failed: $pubLine" }
      }
    } finally {
      if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
    }
  }
} finally {
  $ErrorActionPreference = "Stop"
  Pop-Location
}

[ordered]@{
  version       = "jarvis-release-v1"
  commit        = $sha
  createdAtUtc  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  node          = (& node.exe --version)
  smoke         = $smoke
  publicationSmoke = $publicationSmokeResult
} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $partial "release.json") -Encoding UTF8
Rename-Item -LiteralPath $partial -NewName $name
Write-Host "Built release $name at $final"
