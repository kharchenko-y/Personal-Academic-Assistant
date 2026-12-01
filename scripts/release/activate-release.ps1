<#
H1.3: point %LOCALAPPDATA%\Jarvis\current (a directory junction) at a built release.

Default is a PREVIEW. -Activate repoints the junction and records the previous target in
previous.txt. Rollback = activate the previous release. Tasks and the MCP start script that use
the 'current' path pick the new code up on their next start; nothing is restarted here.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release\activate-release.ps1 -Release <yyyyMMdd-sha8> [-Activate]
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Release,
  [string]$JarvisHome = (Join-Path $env:LOCALAPPDATA "Jarvis"),
  [switch]$Activate
)
$ErrorActionPreference = "Stop"
if ($Release -notmatch '^[0-9]{8}-[0-9a-f]{8}$') { throw "Release name must be yyyyMMdd-sha8." }
$target = Join-Path $JarvisHome "releases\$Release"
$manifest = Join-Path $target "release.json"
if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw "Release $Release is not a completed build (release.json missing)." }
$info = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
if ($info.version -ne "jarvis-release-v1" -or $info.commit -notmatch '^[0-9a-f]{40}$' -or -not $info.commit.StartsWith($Release.Substring(9))) {
  throw "release.json does not match the release name."
}

$current = Join-Path $JarvisHome "current"
$previous = $null
if (Test-Path -LiteralPath $current) {
  $item = Get-Item -LiteralPath $current -Force
  if ($item.LinkType -ne "Junction") { throw "$current exists and is not a junction; refusing to touch it." }
  $previous = [string]$item.Target
}
[pscustomobject]@{
  mode     = $(if ($Activate) { "activate" } else { "preview_only" })
  current  = $current
  from     = $(if ($previous) { $previous } else { "(none)" })
  to       = $target
  commit   = $info.commit
} | Format-List
if (-not $Activate) {
  Write-Host "Preview only. Nothing was changed. Re-run with -Activate."
  return
}
if ($previous) {
  # Removes only the junction itself, never the release it points at.
  [System.IO.Directory]::Delete($current)
  Set-Content -LiteralPath (Join-Path $JarvisHome "previous.txt") -Value $previous -Encoding UTF8
}
New-Item -ItemType Junction -Path $current -Target $target | Out-Null
Write-Host "current -> $target"
