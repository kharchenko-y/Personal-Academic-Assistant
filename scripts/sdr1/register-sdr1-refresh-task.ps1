<#
SDR-1: registers (or previews) the supervised read-only refresh task:
06:00, 15:00 and 20:00 daily, plus once shortly after the owner logs on.

Default is a PREVIEW: nothing is created or changed unless -Register is passed.
The protected task "Jarvis Academic Refresh MCP" is never touched.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sdr1\register-sdr1-refresh-task.ps1 `
    -RepoRoot C:\path\to\checkout -DbPath C:\path\to\world-state.sqlite [-CredentialsDir C:\path\to\credentials] [-StateDir C:\abs\sdr1-refresh -MoodleEnv C:\abs\moodle.env [-PublicationRoot C:\abs\published]] [-Morning 06:00] [-Afternoon 15:00] [-Evening 20:00] [-NoLogonRun] [-Register]

Release-folder layout (docs/jarvis/RELEASE_FOLDER_PLAN.md): -StateDir and -MoodleEnv (absolute,
both or neither) keep SDR-1 state and the Moodle env file outside the code folder. They are the
wrapper's 4th and 5th arguments, so -CredentialsDir is then required.

Task properties:
  - runs only while the owner is logged on (no stored password), limited rights;
  - StartWhenAvailable: a run missed during sleep starts after wake;
  - a logon run (5 minute delay) covers a laptop that was off at the scheduled times;
    when nothing is due SDR-1 is a no-op without provider access;
  - never wakes the computer; 30 minute execution limit; a second instance is ignored;
  - no retries (RestartCount 0). SDR-1 itself also enforces single-flight and a
    minimum interval, so a late "missed" start cannot double-run.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RepoRoot,
  [Parameter(Mandatory = $true)][string]$DbPath,
  # Directory holding google-calendar.env and gmail-readonly.env (read in place).
  [string]$CredentialsDir = "",
  # Release-folder layout: absolute SDR-1 state directory and Moodle env file (both or neither).
  [string]$StateDir = "",
  [string]$MoodleEnv = "",
  # Published generation (#181): absolute publication root (printable ASCII, existing plain
  # directory). Off unless given; needs the release layout (StateDir/MoodleEnv).
  [string]$PublicationRoot = "",
  [string]$Morning = "06:00",
  [string]$Afternoon = "15:00",
  # Evening run keeps 6h workload scopes fresh into the evening (Fable F2).
  [string]$Evening = "20:00",
  [switch]$NoLogonRun,
  [string]$TaskName = "Jarvis SDR-1 Academic Refresh",
  [switch]$Register
)
$ErrorActionPreference = "Stop"

$protected = "Jarvis Academic Refresh MCP"
if ($TaskName -ieq $protected -or $TaskName -notmatch '^Jarvis SDR-1 [A-Za-z0-9 ._-]{1,60}$') {
  throw "Refusing task name '$TaskName' (protected or outside the SDR-1 namespace)."
}
foreach ($t in @($Morning, $Afternoon, $Evening)) {
  if ($t -notmatch '^([01]\d|2[0-3]):[0-5]\d$') { throw "Time '$t' must be HH:mm." }
}
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
if (-not [System.IO.Path]::IsPathRooted($DbPath)) { throw "DbPath must be absolute." }
$wrapper = Join-Path $RepoRoot "scripts\sdr1\run-sdr1-refresh.cmd"
$cli = Join-Path $RepoRoot "jarvis-core\src\cli\run-sdr1-supervised-refresh.js"
foreach ($p in @($wrapper, $cli)) { if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing $p" } }
$node = (Get-Command node.exe -ErrorAction Stop).Source

$argument = '/d /c ""' + $wrapper + '" "' + $node + '" "' + $DbPath + '"'
if ($CredentialsDir) {
  if (-not (Test-Path -LiteralPath $CredentialsDir -PathType Container)) { throw "CredentialsDir does not exist." }
  $CredentialsDir = (Resolve-Path -LiteralPath $CredentialsDir).Path.TrimEnd('\')
  $argument += ' "' + $CredentialsDir + '"'
}
if ([bool]$StateDir -ne [bool]$MoodleEnv) { throw "StateDir and MoodleEnv must be given together." }
if ($StateDir) {
  if (-not $CredentialsDir) { throw "StateDir/MoodleEnv need CredentialsDir (wrapper argument order)." }
  foreach ($p in @($StateDir, $MoodleEnv)) {
    if (-not [System.IO.Path]::IsPathRooted($p) -or $p -match '"') { throw "StateDir and MoodleEnv must be absolute paths." }
  }
  if (-not (Test-Path -LiteralPath $StateDir -PathType Container)) { throw "StateDir does not exist." }
  # Existence only; the file is never opened here.
  if (-not (Test-Path -LiteralPath $MoodleEnv -PathType Leaf)) { throw "MoodleEnv file does not exist." }
  $StateDir = (Resolve-Path -LiteralPath $StateDir).Path.TrimEnd('\')
  $MoodleEnv = (Resolve-Path -LiteralPath $MoodleEnv).Path
  $argument += ' "' + $StateDir + '" "' + $MoodleEnv + '"'
}
if ($PublicationRoot) {
  if (-not $StateDir) { throw "PublicationRoot needs StateDir/MoodleEnv (wrapper argument order)." }
  # A subset of the Node rule that is also inert inside `cmd.exe /c "..."` (no % ! ^ & | < > ( ) "),
  # never a drive root (TrimEnd would turn "C:\" into the drive-relative "C:").
  if ($PublicationRoot -notmatch '^[A-Za-z]:\\[A-Za-z0-9 ._\\-]+$') { throw "PublicationRoot must be an absolute path of letters, digits, space, dot, underscore, hyphen." }
  $full = [System.IO.Path]::GetFullPath($PublicationRoot).TrimEnd([char]92)
  if ($full.Length -le 2) { throw "PublicationRoot must not be a drive root." }
  $rootItem = Get-Item -LiteralPath $full -ErrorAction Stop
  if (-not $rootItem.PSIsContainer) { throw "PublicationRoot must be an existing directory." }
  # Every component of the chain must be a plain directory, as the Node lock helper requires.
  for ($part = $rootItem; $null -ne $part; $part = $part.Parent) {
    if ($part.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "PublicationRoot must not contain a junction or symbolic link." }
  }
  $argument += ' "' + $rootItem.FullName.TrimEnd([char]92) + '"'
}
$argument += '"'
$stopPath = $(if ($StateDir) { Join-Path $StateDir "STOP" } else { "data\sdr1-refresh\STOP" })
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument $argument -WorkingDirectory $RepoRoot
$triggers = @(
  (New-ScheduledTaskTrigger -Daily -At $Morning),
  (New-ScheduledTaskTrigger -Daily -At $Afternoon),
  (New-ScheduledTaskTrigger -Daily -At $Evening)
)
if (-not $NoLogonRun) {
  $logon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $logon.Delay = "PT5M"
  $triggers += $logon
}
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
  -MultipleInstances IgnoreNew `
  -RestartCount 0 `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries
$settings.WakeToRun = $false
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
[pscustomobject]@{
  mode        = $(if ($Register) { "register" } else { "preview_only" })
  taskName    = $TaskName
  existing    = [bool]$existing
  triggers    = "$Morning, $Afternoon, $Evening daily (missed runs start after wake)" + $(if ($NoLogonRun) { "" } else { "; at logon +5 min" })
  execute     = "cmd.exe $argument"
  workingDir  = $RepoRoot
  stateDir    = $(if ($StateDir) { $StateDir } else { "data\sdr1-refresh (in RepoRoot)" })
  runAs       = "$env:USERNAME (interactive only, limited)"
} | Format-List

if (-not $Register) {
  Write-Host "Preview only. Nothing was created or changed. Re-run with -Register after owner approval."
  return
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings `
  -Principal $principal -Description "SDR-1 supervised read-only academic refresh (owner grant required; kill switch: $stopPath)" `
  -Force | Out-Null
Write-Host "Registered '$TaskName'."
