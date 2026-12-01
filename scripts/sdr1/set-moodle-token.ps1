<#
SDR-1: owner-only helper that stores the VU Moodle token for unattended refresh.
The token is typed hidden, written to <credentials dir>\moodle.env and never echoed.
Credentials dir: -CredentialsDir, else %LOCALAPPDATA%\Jarvis\credentials (release-folder layout)
when it exists, else data\credentials in this checkout (gitignored).
Run it yourself:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sdr1\set-moodle-token.ps1
#>
param([string]$CredentialsDir = "")
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$releaseCreds = Join-Path $env:LOCALAPPDATA "Jarvis\credentials"
$dir = $(if ($CredentialsDir) { $CredentialsDir } elseif (Test-Path -LiteralPath $releaseCreds -PathType Container) { $releaseCreds } else { Join-Path $repo "data\credentials" })
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$secure = Read-Host "VU Moodle token, or the whole moodlemobile://token=... link (hidden)" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
  # Mobile-app launch redirect: moodlemobile://token=BASE64("signature:::token[:::privatetoken]")
  $plain = $plain.Trim("'", '"')
  $encoded = $null
  if ($plain -match '^moodlemobile://token=([A-Za-z0-9+/=_-]+)$') { $encoded = $Matches[1] }
  elseif ($plain -notmatch '^[a-f0-9]{32}$' -and $plain -match '^[A-Za-z0-9+/_-]{40,}={0,2}$') { $encoded = $plain }
  if ($encoded) {
    $b64 = $encoded.Replace('-', '+').Replace('_', '/')
    while ($b64.Length % 4) { $b64 += '=' }
    try { $parts = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) -split ':::' } catch { $parts = @() }
    if ($parts.Count -lt 2) { throw "The moodlemobile link could not be decoded. Nothing saved." }
    $plain = $parts[1]
    $parts = $null
  }
  if ($plain.Length -lt 8 -or $plain -match '\s') { throw "Token looks invalid (too short or contains spaces). Nothing saved." }
  # Works / does-not-work check (read-only core_webservice_get_site_info); prints no values.
  $verdict = "unknown"
  try {
    $site = Invoke-RestMethod -Method Post -Uri "https://emokymai.vu.lt/webservice/rest/server.php" -TimeoutSec 30 `
      -Body @{ wstoken = $plain; wsfunction = "core_webservice_get_site_info"; moodlewsrestformat = "json" }
    if ($site.userid -is [int] -or $site.userid -is [long]) { $verdict = "works" }
    elseif ($site.errorcode -match '^[a-z0-9_]{1,60}$') { $verdict = "does_not_work ($($site.errorcode))" }
    else { $verdict = "does_not_work" }
  } catch { $verdict = "check_failed (network)" }
  if ($verdict -ne "works") { throw "Moodle rejected this token: $verdict. Nothing saved." }
  $target = Join-Path $dir "moodle.env"
  [IO.File]::WriteAllText($target, "VU_MOODLE_TOKEN=$plain`n", [Text.UTF8Encoding]::new($false))
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  $plain = $null
}
Write-Host "Token works. Saved to $(Join-Path $dir 'moodle.env') (value not shown)."
