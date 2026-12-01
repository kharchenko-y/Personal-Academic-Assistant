param(
    [Parameter(Mandatory=$true)]
    [ValidateSet('Install','Inspect','InspectDisabledRecovery','InspectDisabledLegacy','MigrateDisabledHeadless','Update','Remove')]
    [string]$Mode,
    [ValidateRange(1,60)]
    [int]$IntervalMinutes = 5,
    [ValidateRange(0,60)]
    [int]$ExpectedCurrentIntervalMinutes = 0,
    [string]$ExpectedTaskXmlSha256 = ''
)
# ACQ-2B ONLY. NEVER manage any existing production Scheduled Task.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$taskName = 'Jarvis ACQ2B Synthetic Lifecycle'
$description = 'Jarvis ACQ2B provider-free synthetic lifecycle v1; no production acquisition'
$taskPath = '\'
# Indefinite daily recurrence with a fresh repetition window every day.
$startBoundary = '2020-01-01T00:00:00'
# Installed Windows Task Scheduler XML stores StartBoundary with the local
# timezone offset. Bind that offset exactly at the fixed historical anchor date
# (including DST rules), not to an arbitrary UTC or zone-bearing timestamp.
$fixedAnchor = [datetime]::ParseExact($startBoundary, 'yyyy-MM-ddTHH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
$anchorOffset = [TimeZoneInfo]::Local.GetUtcOffset($fixedAnchor)
$expectedStartBoundary = ([DateTimeOffset]::new($fixedAnchor, $anchorOffset)).ToString(
    'yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture)
# Windows may serialize the identical anchor instant using a daylight/current
# offset. Only offsets derived from this host's own zone are admissible.
$permittedStartOffsets = [TimeSpan[]]@(
    $anchorOffset,
    [TimeZoneInfo]::Local.GetUtcOffset($fixedAnchor.AddMonths(6)),
    [TimeZoneInfo]::Local.GetUtcOffset([DateTime]::Now)
)
. (Join-Path $PSScriptRoot 'start-boundary-contract.ps1')
$repetitionDuration = 'P1D'
$expectedCurrentInterval = if ($ExpectedCurrentIntervalMinutes -eq 0) { $IntervalMinutes } else { $ExpectedCurrentIntervalMinutes }
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$entrypoint = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'launch-contained.ps1'))
$powershell = [IO.Path]::GetFullPath((Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'))
$wscript = [IO.Path]::GetFullPath((Join-Path $env:SystemRoot 'System32\wscript.exe'))
$headlessEntrypoint = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'launch-headless.js'))
if (-not (Test-Path -LiteralPath $entrypoint -PathType Leaf) -or
    -not (Test-Path -LiteralPath $headlessEntrypoint -PathType Leaf) -or
    -not (Test-Path -LiteralPath $wscript -PathType Leaf)) { throw 'acq2b_entrypoint_missing' }
if ($repoRoot.Contains('"') -or $repoRoot.Contains('%')) { throw 'acq2b_path_invalid' }
$legacyActionArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $entrypoint + '"'
$actionArguments = '//B //Nologo "' + $headlessEntrypoint + '"'
function Assert-WshPolicyAvailable {
    foreach ($key in @('HKLM:\SOFTWARE\Microsoft\Windows Script Host\Settings',
                      'HKCU:\SOFTWARE\Microsoft\Windows Script Host\Settings')) {
        $keyItem = Get-Item -LiteralPath $key -ErrorAction SilentlyContinue
        if ($null -eq $keyItem) { continue }
        # An absent Enabled value is Windows' permitted default; a present
        # explicit block (or malformed policy) must fail closed.
        if (@($keyItem.GetValueNames()) -contains 'Enabled') {
            $raw = $keyItem.GetValue('Enabled')
            if ($raw -isnot [int] -or $raw -ne 1) {
                throw 'acq2b_wsh_policy_disabled'
            }
        }
    }
}
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (-not $currentSid.StartsWith('S-1-5-21-')) { throw 'acq2b_interactive_user_required' }
if ($env:JARVIS_OPERATION_MODE -ne 'halt' -or $env:JARVIS_ALLOW_NETWORK -ne 'false') {
    throw 'acq2b_unsafe_environment'
}
foreach ($name in @('VU_MOODLE_TOKEN','GMAIL_ACCESS_TOKEN','GMAIL_REFRESH_TOKEN',
    'GMAIL_READONLY_REFRESH_TOKEN','GMAIL_OAUTH_CLIENT_ID','GMAIL_OAUTH_CLIENT_SECRET',
    'GOOGLE_GMAIL_REFRESH_TOKEN','GOOGLE_CALENDAR_REFRESH_TOKEN',
    'JARVIS_EXTERNAL_WRITE_AUTHORIZED','JARVIS_ALLOW_WRITES','JARVIS_ALLOW_EXTERNAL_WRITES')) {
    if ([Environment]::GetEnvironmentVariable($name, 'Process') -ne $null) { throw 'acq2b_forbidden_environment' }
}

function Get-ExactTask {
    $result = @(Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue)
    if ($result.Count -gt 1) { throw 'acq2b_task_ambiguous' }
    if ($result.Count -eq 0) { return $null }
    return $result[0]
}
function Assert-SafeTask($task, [int]$expectedIntervalMinutes, [bool]$expectDisabledRecovery = $false, [bool]$legacyAction = $false) {
    if ($null -eq $task) { throw 'acq2b_task_missing' }
    if ($task.TaskName -cne $taskName -or $task.TaskPath -ne $taskPath) { throw 'acq2b_task_identity_mismatch' }
    if ($task.Description -cne $description) { throw 'acq2b_task_provenance_mismatch' }
    if ($task.Actions.Count -ne 1 -or $task.Triggers.Count -ne 1) { throw 'acq2b_extra_action_or_trigger' }
    $action = $task.Actions[0]
    $expectedExe = if ($legacyAction) { $powershell } else { $wscript }
    $expectedArgs = if ($legacyAction) { $legacyActionArguments } else { $actionArguments }
    if ($action.Execute -ine $expectedExe -or $action.Arguments -cne $expectedArgs -or
        $action.WorkingDirectory -ine $repoRoot) {
        throw 'acq2b_task_action_mismatch'
    }
    $actualUserId = [string]$task.Principal.UserId
    $actualSid = $actualUserId
    if ($actualUserId -notmatch '^S-1-[0-9-]+$') {
        try {
            $actualSid = (New-Object Security.Principal.NTAccount($actualUserId)).Translate(
                [Security.Principal.SecurityIdentifier]).Value
        } catch {
            throw 'acq2b_task_principal_user_unresolved'
        }
    }
    if ($actualSid -ne $currentSid) { throw 'acq2b_task_principal_user_mismatch' }
    if ([string]$task.Principal.LogonType -ne 'Interactive') {
        throw 'acq2b_task_principal_logon_mismatch'
    }
    if ([string]$task.Principal.RunLevel -notin @('Limited','LeastPrivilege')) {
        throw 'acq2b_task_principal_runlevel_mismatch'
    }
    $settings = $task.Settings
    if ([string]$settings.MultipleInstances -ne 'IgnoreNew' -or
        $settings.StartWhenAvailable -ne $true -or
        $settings.WakeToRun -ne $false -or
        $settings.RunOnlyIfIdle -ne $false -or
        $settings.DisallowStartIfOnBatteries -ne $false -or
        $settings.StopIfGoingOnBatteries -ne $false -or
        $settings.RestartCount -ne 0) {
        throw 'acq2b_task_settings_mismatch'
    }
    $limit = [string]$settings.ExecutionTimeLimit
    if ($limit -ne 'PT2M' -and $limit -ne '00:02:00') { throw 'acq2b_task_runtime_mismatch' }
    $trigger = $task.Triggers[0]
    if ($null -eq $trigger.CimClass -or
        $trigger.CimClass.CimClassName -cne 'MSFT_TaskDailyTrigger' -or
        [int]$trigger.DaysInterval -ne 1) {
        throw 'acq2b_task_trigger_type_mismatch'
    }
    $startMatches = Test-Acq2bStartBoundary -Actual ([string]$trigger.StartBoundary) `
        -Expected $expectedStartBoundary -PermittedOffsets $permittedStartOffsets
    $noEndBoundary = [string]::IsNullOrEmpty([string]$trigger.EndBoundary)
    $enabledMatches = $trigger.Enabled -eq $true
    if (-not $startMatches -or -not $noEndBoundary -or -not $enabledMatches) {
        # Diagnostics contain only synthetic scheduling metadata, never tasks'
        # action details, provider data, credentials, or external identities.
        throw ("acq2b_task_trigger_lifetime_mismatch:startEquals={0};noEnd={1};enabled={2};start={3}" -f
            $startMatches, $noEndBoundary, $enabledMatches, [string]$trigger.StartBoundary)
    }
    if ($null -eq $trigger.Repetition) { throw 'acq2b_task_repetition_missing' }
    $repetition = $trigger.Repetition
    try {
        $actualInterval = [Xml.XmlConvert]::ToTimeSpan([string]$repetition.Interval)
        $actualDuration = [Xml.XmlConvert]::ToTimeSpan([string]$repetition.Duration)
    } catch {
        throw 'acq2b_task_repetition_invalid'
    }
    if ($actualInterval -ne (New-TimeSpan -Minutes $expectedIntervalMinutes) -or
        $actualDuration -ne (New-TimeSpan -Days 1) -or
        $repetition.StopAtDurationEnd -ne $false) {
        throw 'acq2b_task_repetition_mismatch'
    }
    $randomDelay = [string]$trigger.RandomDelay
    if (-not [string]::IsNullOrEmpty($randomDelay)) {
        try {
            if ([Xml.XmlConvert]::ToTimeSpan($randomDelay) -ne [TimeSpan]::Zero) {
                throw 'acq2b_task_random_delay_mismatch'
            }
        } catch {
            throw 'acq2b_task_random_delay_mismatch'
        }
    }
    if ($expectDisabledRecovery) {
        # Recovery-only read path: must be exactly the deliberately disabled
        # synthetic task. Does NOT change task or trigger settings.
        if ($task.Settings.Enabled -ne $false -or [string]$task.State -ne 'Disabled') {
            throw 'acq2b_recovery_requires_disabled'
        }
    } elseif ($task.Settings.Enabled -ne $true) {
        throw 'acq2b_task_disabled'
    }
}
function New-ClosedTask {
    Assert-WshPolicyAvailable
    $action = New-ScheduledTaskAction -Execute $wscript -Argument $actionArguments -WorkingDirectory $repoRoot
    # Each daily trigger renews its 24h repetition pattern. No end boundary.
    $anchor = [datetime]::ParseExact($startBoundary, 'yyyy-MM-ddTHH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    $trigger = New-ScheduledTaskTrigger -Daily -At $anchor -DaysInterval 1
    # Daily triggers have no populated Repetition object until an explicit CIM
    # repetition pattern is attached. Create it client-side (no task mutation).
    $pattern = New-CimInstance -Namespace 'Root/Microsoft/Windows/TaskScheduler' `
        -ClassName 'MSFT_TaskRepetitionPattern' -ClientOnly -Property @{
            Interval = [Xml.XmlConvert]::ToString((New-TimeSpan -Minutes $IntervalMinutes))
            Duration = $repetitionDuration
            StopAtDurationEnd = $false
        }
    $trigger.Repetition = $pattern
    $trigger.Enabled = $true
    $principal = New-ScheduledTaskPrincipal -UserId $currentSid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -RestartCount 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    return New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description $description
}

# Standalone ACQ-2B fixture only. No recursive deletion, no user-supplied path.
# Node owns fixture-root selection. PowerShell TEMP/TMP precedence may differ
# from Node (notably on hosted Windows runners). Resolve the EXACT worker root
# using the already-required node.exe runtime, never a caller-supplied path.
# Match Node's documented Windows order: TEMP before TMP; when neither is
# available, refuse cleanup rather than guess a fixture path.
$nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
$workerTempOutput = @(& $nodeExecutable -p 'process.env.TEMP || process.env.TMP')
if ($LASTEXITCODE -ne 0 -or $workerTempOutput.Count -ne 1 -or
    -not [IO.Path]::IsPathRooted([string]$workerTempOutput[0])) {
    throw 'acq2b_worker_temp_root_unavailable'
}
$syntheticRoot = [IO.Path]::GetFullPath((Join-Path ([string]$workerTempOutput[0]) 'jarvis-acq2b-default'))
$syntheticGateName = '.lifecycle-guard'
# A same-volume rename is the worker-admission retirement boundary. The
# closed directory is not an execution root and is never created by workers.
$syntheticRetiredRoot = $syntheticRoot + '.retiring'
function Assert-PlainDirectory([string]$location) {
    $entry = Get-Item -LiteralPath $location -Force -ErrorAction Stop
    if (-not $entry.PSIsContainer -or
        ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'acq2b_fixture_directory_untrusted'
    }
}
function Assert-PlainFile([string]$location, [long]$maximumBytes) {
    $entry = Get-Item -LiteralPath $location -Force -ErrorAction Stop
    if ($entry.PSIsContainer -or
        ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
        $entry.Length -gt $maximumBytes) {
        throw 'acq2b_fixture_file_untrusted'
    }
}
function Assert-OrCreateInstallFixture {
    if (-not (Test-Path -LiteralPath $syntheticRoot)) {
        [void](New-Item -ItemType Directory -Path $syntheticRoot -ErrorAction Stop)
    }
    Assert-PlainDirectory $syntheticRoot
}
function Acquire-SyntheticTeardownGate {
    # Remove must never create an absent instance merely to dismantle it.
    if (-not (Test-Path -LiteralPath $syntheticRoot)) {
        throw 'acq2b_fixture_not_installed'
    }
    Assert-PlainDirectory $syntheticRoot
    $gate = Join-Path $syntheticRoot $syntheticGateName
    $acquired = $false
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        try {
            [void](New-Item -ItemType Directory -Path $gate -ErrorAction Stop)
            $acquired = $true
            break
        } catch {
            if (-not (Test-Path -LiteralPath $gate)) { throw }
            Assert-PlainDirectory $gate
            Start-Sleep -Milliseconds 25
        }
    }
    if (-not $acquired) { throw 'acq2b_lifecycle_mutex_ambiguous' }
    return $gate
}

# Closed nested v3 journal verification, before ANY fixture/task write.
$C0Units = @('moodle:capabilities','moodle:courses','moodle:assignments','moodle:submissions',
    'moodle:quizzes','moodle:activityCompletion','moodle:announcements',
    'moodle:courseUpdates','calendar:grouped','gmail:health_receipts')
$C0Outcomes = @('completed','transient_failure','rate_limited','authentication_required',
    'permission_denied','malformed_result','replay_integrity_failure','recovery_required','unknown')
function Assert-C0Object($obj,[string[]]$keys) {
    if ($null -eq $obj -or $obj -isnot [pscustomobject]) { throw 'acq2b_journal_nested_shape_invalid' }
    $names = @($obj.PSObject.Properties.Name)
    if ($names.Count -ne $keys.Count) { throw 'acq2b_journal_nested_shape_invalid' }
    foreach($key in $keys) { if ($names -cnotcontains $key) { throw 'acq2b_journal_nested_shape_invalid' } }
}
function Assert-C0Uint($v) {
    if (($v -isnot [int] -and $v -isnot [long]) -or $v -lt 0 -or
        $v -gt 9007199254740991) { throw 'acq2b_journal_nested_value_invalid' }
}
function Assert-C0MaybeUint($v) { if ($null -ne $v) { Assert-C0Uint $v } }
function Assert-C0Pattern($v,[string]$pattern) {
    if ($v -isnot [string] -or $v -cnotmatch $pattern) { throw 'acq2b_journal_nested_value_invalid' }
}
function Assert-C0MaybePattern($v,[string]$pattern) {
    if ($null -ne $v) { Assert-C0Pattern $v $pattern }
}
function Assert-C0Counters($obj) {
    Assert-C0Object $obj $C0Units
    foreach($id in $C0Units) { Assert-C0Uint $obj.PSObject.Properties[$id].Value }
}
function Assert-C0Budget($obj) {
    Assert-C0Object $obj @('attempts','httpAttempts','oauthAttempts','runtimeMs','unitAttempts')
    foreach($field in @('attempts','httpAttempts','oauthAttempts','runtimeMs')) {
        Assert-C0Uint $obj.$field
    }
    Assert-C0Counters $obj.unitAttempts
}
function Assert-C0Binding($obj) {
    Assert-C0Object $obj @('replayDigest','durableFingerprint')
    Assert-C0Pattern $obj.replayDigest '^[a-f0-9]{64}$'
    Assert-C0Pattern $obj.durableFingerprint '^[a-f0-9]{64}$'
}
function Assert-C0NestedJournal($j) {
    Assert-C0Pattern $j.grantRef '^sgrant\.[a-f0-9]{32}$'
    if ($j.grantAccountingRef -cne $j.grantRef) {
        Assert-C0Pattern $j.grantAccountingRef '^sacct\.[a-f0-9]{32}$'
    }
    Assert-C0Pattern $j.runtimeEpoch '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
    foreach($field in @('createdAtUnix','updatedAtUnix','lastWallUnix')) {
        Assert-C0Uint $j.$field
    }
    if ($j.updatedAtUnix -lt $j.createdAtUnix -or $j.lastWallUnix -lt $j.updatedAtUnix) {
        throw 'acq2b_journal_nested_value_invalid'
    }
    Assert-C0Uint $j.budgetWindow.startedAtUnix
    Assert-C0MaybeUint $j.budgetWindow.lastChargeAtUnix
    Assert-C0Counters $j.budgetWindow.unitAttempts
    $charged = $false
    foreach($field in @('attempts','httpAttempts','oauthAttempts','runtimeMs')) {
        Assert-C0Uint $j.budgetWindow.$field
        if ($j.budgetWindow.$field -gt 0) { $charged = $true }
    }
    foreach($id in $C0Units) {
        if ($j.budgetWindow.unitAttempts.PSObject.Properties[$id].Value -gt 0) { $charged = $true }
    }
    if ($charged -ne ($null -ne $j.budgetWindow.lastChargeAtUnix) -or
        $j.budgetWindow.startedAtUnix -gt $j.lastWallUnix -or
        ($null -ne $j.budgetWindow.lastChargeAtUnix -and
         ($j.budgetWindow.lastChargeAtUnix -lt $j.budgetWindow.startedAtUnix -or
          $j.budgetWindow.lastChargeAtUnix -gt $j.lastWallUnix))) {
        throw 'acq2b_journal_nested_value_invalid'
    }
    Assert-C0Object $j.units $C0Units
    foreach($id in $C0Units) {
        $u = $j.units.PSObject.Properties[$id].Value
        Assert-C0Object $u @('failureStreak','nextAttemptNotBeforeUnix','rateLimitNotBeforeUnix',
            'authenticationRequired','authorizationBlocked','recoveryRequired','lastOutcome',
            'lastCompletedAtUnix','lastRecoveryRef')
        Assert-C0Uint $u.failureStreak
        foreach($field in @('nextAttemptNotBeforeUnix','rateLimitNotBeforeUnix','lastCompletedAtUnix')) {
            Assert-C0MaybeUint $u.$field
        }
        foreach($field in @('authenticationRequired','authorizationBlocked','recoveryRequired')) {
            if ($u.$field -isnot [bool]) { throw 'acq2b_journal_nested_value_invalid' }
        }
        if ($null -ne $u.lastOutcome -and $C0Outcomes -cnotcontains $u.lastOutcome) {
            throw 'acq2b_journal_nested_value_invalid'
        }
        Assert-C0MaybePattern $u.lastRecoveryRef '^sha256:[a-f0-9]{64}$'
    }
    $runIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach($run in $j.runs) {
        Assert-C0Object $run @('runId','runtimeEpoch','state','unitIds','candidatePlanDigest',
            'effectivePlanDigest','initialStateBinding','reservedAtUnix','startedAtUnix',
            'completedAtUnix','outcomeCategory','finalStateBinding','reservedBudget','artifactRefs','uncertain',
            'unitOutcomes','outcomeProvenance')
        Assert-C0Pattern $run.runId '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
        Assert-C0Pattern $run.runtimeEpoch '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
        if (-not $runIds.Add($run.runId)) { throw 'acq2b_journal_nested_value_invalid' }
        if ($run.unitIds -isnot [array] -or $run.unitIds.Count -lt 1 -or
            $run.unitIds.Count -gt $C0Units.Count) { throw 'acq2b_journal_nested_shape_invalid' }
        $selected = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach($id in $run.unitIds) {
            if ($id -isnot [string] -or $C0Units -cnotcontains $id -or
                -not $selected.Add($id)) { throw 'acq2b_journal_nested_value_invalid' }
        }
        Assert-C0Pattern $run.candidatePlanDigest '^[a-f0-9]{64}$'
        Assert-C0Pattern $run.effectivePlanDigest '^[a-f0-9]{64}$'
        Assert-C0Binding $run.initialStateBinding
        Assert-C0Uint $run.reservedAtUnix
        Assert-C0MaybeUint $run.startedAtUnix
        Assert-C0MaybeUint $run.completedAtUnix
        if ($run.state -cne 'completed' -or $run.uncertain -isnot [bool] -or $run.uncertain) {
            throw 'acq2b_journal_unresolved_or_uncertain'
        }
        if ($null -eq $run.completedAtUnix -or $run.completedAtUnix -lt $run.reservedAtUnix -or
            $run.completedAtUnix -gt $j.lastWallUnix -or
            ($null -ne $run.startedAtUnix -and
             ($run.startedAtUnix -lt $run.reservedAtUnix -or
              $run.startedAtUnix -gt $run.completedAtUnix)) -or
            $C0Outcomes -cnotcontains $run.outcomeCategory) {
            throw 'acq2b_journal_nested_value_invalid'
        }
        if ($null -ne $run.finalStateBinding) { Assert-C0Binding $run.finalStateBinding }
        Assert-C0Budget $run.reservedBudget
        if ($run.reservedBudget.attempts -ne 1) { throw 'acq2b_journal_nested_value_invalid' }
        foreach($id in $C0Units) {
            $expected = if ($selected.Contains($id)) { 1 } else { 0 }
            if ($run.reservedBudget.unitAttempts.PSObject.Properties[$id].Value -ne $expected) {
                throw 'acq2b_journal_nested_value_invalid'
            }
        }
        # v3 does not accept synthetic claims as provider evidence.
        if ($run.unitOutcomes -isnot [array] -or $run.unitOutcomes.Count -ne $run.unitIds.Count -or
            $run.outcomeProvenance -cne 'synthetic_offline') { throw 'acq2b_journal_nested_shape_invalid' }
        $expected = @($C0Units | Where-Object { $selected.Contains($_) })
        if ([string]::Join('|', @($run.unitIds)) -cne [string]::Join('|', $expected)) {
            throw 'acq2b_journal_nested_value_invalid'
        }
        for ($index=0; $index -lt $run.unitOutcomes.Count; $index++) {
            $u = $run.unitOutcomes[$index]
            Assert-C0Object $u @('unitId','disposition','dispatch','providerContact','publication',
                'errorCode','retryNotBeforeUnix','httpAttempts','oauthAttempts','evidenceRefs',
                'initialStateBinding','finalStateBinding')
            if ($u.unitId -cne $run.unitIds[$index] -or
                @('selected_not_executed','blocked_pre_dispatch') -cnotcontains $u.disposition -or
                $u.dispatch -cne 'not_dispatched' -or $u.providerContact -cne 'unknown' -or
                $u.publication -cne 'unknown' -or $null -ne $u.retryNotBeforeUnix -or
                $null -ne $u.httpAttempts -or $null -ne $u.oauthAttempts -or
                $null -ne $u.finalStateBinding) { throw 'acq2b_journal_nested_value_invalid' }
            Assert-C0Binding $u.initialStateBinding
            if ($u.initialStateBinding.replayDigest -cne $run.initialStateBinding.replayDigest -or
                $u.initialStateBinding.durableFingerprint -cne $run.initialStateBinding.durableFingerprint) {
                throw 'acq2b_journal_nested_value_invalid'
            }
            if ($u.disposition -ceq 'selected_not_executed' -and $null -ne $u.errorCode) {
                throw 'acq2b_journal_nested_value_invalid'
            }
            if ($u.disposition -ceq 'blocked_pre_dispatch' -and
                @('transient_failure','rate_limited','authentication_required','permission_denied',
                'malformed_result','replay_integrity_failure','blocked_dependency') -cnotcontains $u.errorCode) {
                throw 'acq2b_journal_nested_value_invalid'
            }
            if ($u.evidenceRefs -isnot [array] -or $u.evidenceRefs.Count -gt 16) {
                throw 'acq2b_journal_nested_shape_invalid'
            }
            $seenEvidence = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
            foreach ($ref in $u.evidenceRefs) {
                Assert-C0Pattern $ref '^sha256:[a-f0-9]{64}$'
                if (-not $seenEvidence.Add($ref)) { throw 'acq2b_journal_nested_value_invalid' }
            }
        }
        if ($run.artifactRefs -isnot [array] -or $run.artifactRefs.Count -gt 16) {
            throw 'acq2b_journal_nested_shape_invalid'
        }
        $refs = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach($value in $run.artifactRefs) {
            Assert-C0Pattern $value '^sha256:[a-f0-9]{64}$'
            if (-not $refs.Add($value)) { throw 'acq2b_journal_nested_value_invalid' }
        }
    }
    foreach($receipt in $j.receipts) {
        Assert-C0Object $receipt @('runId','kind','status','recordedAtUnix','reason',
            'candidatePlanDigest','effectivePlanDigest','nextEligibleAtUnix')
        Assert-C0Pattern $receipt.runId '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
        if ($receipt.kind -cne 'reconciliation' -or $receipt.status -cne 'no_op') {
            throw 'acq2b_journal_nested_value_invalid'
        }
        Assert-C0Uint $receipt.recordedAtUnix
        if ($receipt.recordedAtUnix -gt $j.lastWallUnix) {
            throw 'acq2b_journal_nested_value_invalid'
        }
        Assert-C0Pattern $receipt.reason '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
        Assert-C0Pattern $receipt.candidatePlanDigest '^[a-f0-9]{64}$'
        Assert-C0Pattern $receipt.effectivePlanDigest '^[a-f0-9]{64}$'
        Assert-C0MaybeUint $receipt.nextEligibleAtUnix
    }
}

function Get-ValidatedSyntheticArtifacts([string]$gate) {
    Assert-PlainDirectory $syntheticRoot
    $validated = [Collections.Generic.List[string]]::new()
    $items = @(Get-ChildItem -LiteralPath $syntheticRoot -Force -ErrorAction Stop)
    foreach ($item in $items) {
        if ($item.FullName -eq $gate) {
            Assert-PlainDirectory $gate
            continue
        }
        # Any active worker, ACQ-2A lease, mutation lock, journal
        # temporary file, junction or unknown artifact blocks teardown.
        if ($item.PSIsContainer -or
            ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw 'acq2b_fixture_unexpected_entry'
        }
        if ($item.Name -eq 'scheduler-journal.json') {
            Assert-PlainFile $item.FullName 1048576
            try { $journal = Get-Content -LiteralPath $item.FullName -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop }
            catch { throw 'acq2b_journal_provenance_invalid' }
            # A legacy v1 budget may have forgotten charges. NEVER accept it
            # for mutating Remove/migration; only fresh v2 synthetic evidence
            # is eligible for hosted fixture lifecycle teardown.
            if ($journal.version -cne 'scheduled-acquisition-journal-v3' -or
                $journal.installationId -cne 'acq2b.synthetic.local' -or
                $journal.databaseIdentity -cne 'acq2b.disposable.synthetic' -or
                $journal.policyIdentity -cne 'scheduled-acquisition-policy-v1') {
                throw 'acq2b_journal_provenance_invalid'
            }
            $journalKeys = @($journal.PSObject.Properties.Name | Sort-Object)
            $expectedJournalKeys = @('version','installationId','databaseIdentity','policyIdentity',
                'grantRef','grantAccountingRef','createdAtUnix','updatedAtUnix','lastWallUnix',
                'runtimeEpoch','budgetWindow','units','runs','receipts' | Sort-Object)
            if (([string]::Join('|',$journalKeys)) -cne ([string]::Join('|',$expectedJournalKeys)) -or
                $null -eq $journal.budgetWindow -or $null -eq $journal.runs -or $null -eq $journal.receipts) {
                throw 'acq2b_journal_provenance_invalid'
            }
            $budgetKeys = @($journal.budgetWindow.PSObject.Properties.Name | Sort-Object)
            $expectedBudgetKeys = @('startedAtUnix','lastChargeAtUnix','attempts','httpAttempts',
                'oauthAttempts','runtimeMs','unitAttempts' | Sort-Object)
            if (([string]::Join('|',$budgetKeys)) -cne ([string]::Join('|',$expectedBudgetKeys)) -or
                $null -eq $journal.budgetWindow.unitAttempts -or
                @($journal.runs).Count -gt 128 -or @($journal.receipts).Count -gt 32) {
                throw 'acq2b_journal_provenance_invalid'
            }
            foreach ($key in @('attempts','httpAttempts','oauthAttempts','runtimeMs')) {
                $amount = $journal.budgetWindow.$key
                if ($null -eq $amount -or $amount -isnot [ValueType] -or
                    [decimal]$amount -lt 0) {
                    throw 'acq2b_journal_provenance_invalid'
                }
            }
            if ($null -eq $journal.budgetWindow.lastChargeAtUnix -and
                ($journal.budgetWindow.attempts -gt 0 -or $journal.budgetWindow.httpAttempts -gt 0 -or
                 $journal.budgetWindow.oauthAttempts -gt 0 -or $journal.budgetWindow.runtimeMs -gt 0)) {
                throw 'acq2b_journal_provenance_invalid'
            }
            # PowerShell 5.1 may enumerate an empty JSON array via @(...)
            # as one null element. Check the actual JSON collection instead;
            # empty runs is a valid fresh/no-op synthetic fixture.
            if ($journal.runs -isnot [array] -or $journal.receipts -isnot [array]) {
                throw 'acq2b_journal_provenance_invalid'
            }
            Assert-C0NestedJournal $journal
            foreach ($run in $journal.runs) {
                if ($null -eq $run -or $run.state -cne 'completed' -or
                    $run.uncertain -isnot [bool] -or [bool]$run.uncertain) {
                    throw 'acq2b_journal_unresolved_or_uncertain'
                }
            }
        } elseif ($item.Name -cmatch '^receipt-(acq2b-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$') {
            Assert-PlainFile $item.FullName 8192
            $expectedRunId = $Matches[1]
            try { $receipt = Get-Content -LiteralPath $item.FullName -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop }
            catch { throw 'acq2b_receipt_provenance_invalid' }
            if ($receipt.version -ne 'scheduled-acquisition-windows-worker-v1' -or
                $receipt.runId -cne $expectedRunId -or $receipt.providerCalls -ne 0 -or
                $receipt.oauthCalls -ne 0 -or $receipt.productionWorldStateMutated -ne $false) {
                throw 'acq2b_receipt_provenance_invalid'
            }
        } else {
            # In particular active-*.json and scheduler-journal.json.* locks
            # may never be interpreted as removable inactive artifacts.
            throw 'acq2b_fixture_unexpected_entry'
        }
        $validated.Add($item.FullName)
    }
    return $validated.ToArray()
}
function Remove-VerifiedSyntheticFixture([string[]]$artifacts) {
    # The old admission path has already been atomically retired while its
    # guard remains held. No worker can re-create the old root or enter here.
    Assert-PlainDirectory $syntheticRetiredRoot
    $retiredGate = Join-Path $syntheticRetiredRoot $syntheticGateName
    foreach ($file in $artifacts) {
        # Only validated direct children of the originally inspected root.
        if ([IO.Path]::GetDirectoryName($file) -ine $syntheticRoot) {
            throw 'acq2b_fixture_artifact_path_mismatch'
        }
        $closedFile = Join-Path $syntheticRetiredRoot ([IO.Path]::GetFileName($file))
        Assert-PlainFile $closedFile 1048576
        Remove-Item -LiteralPath $closedFile -Force -ErrorAction Stop
    }
    Assert-PlainDirectory $retiredGate
    Remove-Item -LiteralPath $retiredGate -Force -ErrorAction Stop
    Assert-PlainDirectory $syntheticRetiredRoot
    Remove-Item -LiteralPath $syntheticRetiredRoot -Force -ErrorAction Stop
    if ((Test-Path -LiteralPath $syntheticRoot) -or
        (Test-Path -LiteralPath $syntheticRetiredRoot)) {
        throw 'acq2b_fixture_residue'
    }
}
function Wait-CiTeardownBarrier([string]$stage) {
    # Test instrumentation only. The real safety boundary is atomic rename,
    # NOT the presence/timing of this barrier or any sleep interval.
    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { return }
    $location = $env:ACQ2B_CI_TEARDOWN_BARRIER
    if ([string]::IsNullOrEmpty($location)) { return }
    if ($stage -notin @('gate-held','retired')) { throw 'acq2b_ci_stage_invalid' }
    $resolved = [IO.Path]::GetFullPath($location)
    # Windows PowerShell 5.1 runs on .NET Framework (no Path.GetRelativePath).
    $tempPrefix = [IO.Path]::GetFullPath([string]$workerTempOutput[0]).TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar
    if (-not $resolved.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase) -or
        -not [IO.Path]::GetFileName($resolved).StartsWith('jarvis-acq2b-')) {
        throw 'acq2b_ci_barrier_path_invalid'
    }
    Assert-PlainDirectory $resolved
    $ready = Join-Path $resolved $stage
    [IO.File]::WriteAllText($ready, "ready`n")
    $release = Join-Path $resolved ('release-' + $stage)
    for ($attempt=0; $attempt -lt 600; $attempt++) {
        if (Test-Path -LiteralPath $release) {
            Assert-PlainFile $release 1024
            return
        }
        Start-Sleep -Milliseconds 25
    }
    throw 'acq2b_ci_teardown_barrier_timeout'
}

function Get-ExactTaskXml {
    $xml = Export-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction Stop
    if ([string]::IsNullOrWhiteSpace([string]$xml)) { throw 'acq2b_task_xml_unavailable' }
    return [string]$xml
}
function Get-XmlDigest([string]$xml) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($xml)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Get-JournalDigest {
    $file = Join-Path $syntheticRoot 'scheduler-journal.json'
    Assert-PlainFile $file 1048576
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($file)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
# CI-only deterministic migration rollback regression hook. No deployment
# behavior changes: the hook is inert outside GitHub-hosted Windows runners.
function Invoke-CiMigrationFailure([string]$stage) {
    if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { return }
    if ($env:ACQ2B_CI_MIGRATION_FAIL_AT -cne $stage) { return }
    if ($stage -notin @('before-write','after-write')) { throw 'acq2b_ci_migration_stage_invalid' }
    $location = $env:ACQ2B_CI_MIGRATION_BARRIER
    if ($stage -eq 'after-write' -and -not [string]::IsNullOrEmpty($location)) {
        $resolved = [IO.Path]::GetFullPath($location)
        $tempPrefix = [IO.Path]::GetFullPath([string]$workerTempOutput[0]).TrimEnd('\','/') +
            [IO.Path]::DirectorySeparatorChar
        if (-not $resolved.StartsWith($tempPrefix,[StringComparison]::OrdinalIgnoreCase) -or
            -not [IO.Path]::GetFileName($resolved).StartsWith('jarvis-acq2b-')) {
            throw 'acq2b_ci_migration_barrier_path_invalid'
        }
        Assert-PlainDirectory $resolved
        [IO.File]::WriteAllText((Join-Path $resolved 'after-write-ready'),"ready`n")
        $release = Join-Path $resolved 'release-after-write'
        for ($attempt=0; $attempt -lt 600; $attempt++) {
            if (Test-Path -LiteralPath $release) {
                Assert-PlainFile $release 1024
                break
            }
            Start-Sleep -Milliseconds 25
        }
        if (-not (Test-Path -LiteralPath $release)) { throw 'acq2b_ci_migration_barrier_timeout' }
    }
    throw ('acq2b_ci_migration_failure_' + $stage)
}
function Get-OtherTaskInventoryDigest {
    $list = @(Get-ScheduledTask | Where-Object { $_.TaskName -ne $taskName } |
       Sort-Object TaskPath,TaskName | ForEach-Object {
         # Inventory identity only: system tasks may use COM actions without Execute.
         # Never read or print other tasks' action arguments or credential material.
         "$($_.TaskPath)|$($_.TaskName)"
       })
    $joined = [string]::Join("`n", [string[]]$list)
    $bytes = [Text.Encoding]::UTF8.GetBytes($joined)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

$before = Get-OtherTaskInventoryDigest
$existing = Get-ExactTask
$status = $null
switch ($Mode) {
    'Inspect' {
        Assert-SafeTask $existing $expectedCurrentInterval
        $status = 'verified'
    }
    'InspectDisabledRecovery' {
        Assert-SafeTask $existing $expectedCurrentInterval $true
        $status = 'verified_disabled_recovery'
    }
    'InspectDisabledLegacy' {
        Assert-SafeTask $existing $expectedCurrentInterval $true $true
        $status = 'verified_disabled_legacy'
    }
    'MigrateDisabledHeadless' {
        if ($ExpectedTaskXmlSha256 -cnotmatch '^[0-9a-f]{64}$') {
            throw 'acq2b_migration_xml_digest_required'
        }
        Assert-WshPolicyAvailable
        Assert-SafeTask $existing $expectedCurrentInterval $true $true
        if (Test-Path -LiteralPath $syntheticRetiredRoot) {
            throw 'acq2b_retired_fixture_requires_review'
        }
        $gate = Acquire-SyntheticTeardownGate
        $writeAttempted = $false
        $preXmlSha256 = $null
        $postXmlSha256 = $null
        try {
            Assert-SafeTask (Get-ExactTask) $expectedCurrentInterval $true $true
            [void](Get-ValidatedSyntheticArtifacts $gate)
            $journalBefore = Get-JournalDigest
            $preXmlSha256 = Get-XmlDigest (Get-ExactTaskXml)
            if ($preXmlSha256 -cne $ExpectedTaskXmlSha256) {
                throw 'acq2b_migration_xml_digest_mismatch'
            }
            # Recheck exact task identity, disabled state and digest under gate.
            Assert-SafeTask (Get-ExactTask) $expectedCurrentInterval $true $true
            if ((Get-XmlDigest (Get-ExactTaskXml)) -cne $preXmlSha256) {
                throw 'acq2b_migration_xml_changed'
            }
            $newAction = New-ScheduledTaskAction -Execute $wscript -Argument $actionArguments -WorkingDirectory $repoRoot
            $writeAttempted = $true
            Invoke-CiMigrationFailure 'before-write'
            Set-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $newAction -ErrorAction Stop | Out-Null
            Invoke-CiMigrationFailure 'after-write'
            Assert-SafeTask (Get-ExactTask) $expectedCurrentInterval $true
            $postXmlSha256 = Get-XmlDigest (Get-ExactTaskXml)
            if ($postXmlSha256 -ceq $preXmlSha256 -or (Get-JournalDigest) -cne $journalBefore) {
                throw 'acq2b_migration_postflight_invalid'
            }
            $status = 'migrated_disabled_headless'
        } catch {
            $migrationFailure = $_.Exception.Message
            if ($writeAttempted) {
                # A disabled flag alone proves nothing about ownership.
                # Classify exact action provenance before ANY compensation.
                # Foreign action, other settings drift, or ambiguous task:
                # fail closed and leave the registration/evidence untouched.
                $candidate = Get-ExactTask
                if ($null -eq $candidate -or $candidate.Actions.Count -ne 1 -or
                    [string]$candidate.State -ne 'Disabled' -or
                    $candidate.Settings.Enabled -ne $false) {
                    throw ('acq2b_migration_recovery_required:' + $migrationFailure)
                }
                $candidateAction = $candidate.Actions[0]
                $legacyExact = ($candidateAction.Execute -ieq $powershell -and
                    $candidateAction.Arguments -ceq $legacyActionArguments -and
                    $candidateAction.WorkingDirectory -ieq $repoRoot)
                $headlessExact = ($candidateAction.Execute -ieq $wscript -and
                    $candidateAction.Arguments -ceq $actionArguments -and
                    $candidateAction.WorkingDirectory -ieq $repoRoot)
                if (-not $legacyExact -and -not $headlessExact) {
                    throw ('acq2b_migration_recovery_required:unexpected_action:' + $migrationFailure)
                }
                try {
                    Assert-SafeTask $candidate $expectedCurrentInterval $true $legacyExact
                    if ((Get-JournalDigest) -cne $journalBefore) {
                        throw 'acq2b_migration_journal_changed'
                    }
                    if ($legacyExact) {
                        # Set-ScheduledTask did not change anything: prove the
                        # full original XML identity, then fail the migration
                        # without writing to the task.
                        if ((Get-XmlDigest (Get-ExactTaskXml)) -cne $preXmlSha256) {
                            throw 'acq2b_migration_legacy_xml_changed'
                        }
                    } else {
                        # Rollback permitted ONLY for a fully asserted exact
                        # new headless action and unchanged provenance.
                        $headlessXmlSha256 = Get-XmlDigest (Get-ExactTaskXml)
                        Assert-SafeTask (Get-ExactTask) $expectedCurrentInterval $true
                        if ((Get-XmlDigest (Get-ExactTaskXml)) -cne $headlessXmlSha256) {
                            throw 'acq2b_migration_headless_xml_changed'
                        }
                        $oldAction = New-ScheduledTaskAction -Execute $powershell -Argument $legacyActionArguments -WorkingDirectory $repoRoot
                        Set-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $oldAction -ErrorAction Stop | Out-Null
                        Assert-SafeTask (Get-ExactTask) $expectedCurrentInterval $true $true
                        if ((Get-XmlDigest (Get-ExactTaskXml)) -cne $preXmlSha256 -or
                            (Get-JournalDigest) -cne $journalBefore) {
                            throw 'acq2b_migration_rollback_unverified'
                        }
                    }
                } catch {
                    throw ('acq2b_migration_recovery_required:' + $_.Exception.Message)
                }
            }
            throw ('acq2b_migration_failed:' + $migrationFailure)
        } finally {
            if (Test-Path -LiteralPath $gate) {
                Assert-PlainDirectory $gate
                Remove-Item -LiteralPath $gate -Force -ErrorAction Stop
            }
        }
    }
    'Install' {
        if (Test-Path -LiteralPath $syntheticRetiredRoot) {
            throw 'acq2b_retired_fixture_requires_review'
        }
        Assert-OrCreateInstallFixture
        # A preexisting v1/foreign fixture cannot be given a new synthetic
        # task action. Fresh empty roots and fully verified v2-only roots pass.
        [void](Get-ValidatedSyntheticArtifacts $null)
        if ($null -eq $existing) {
            $definition = New-ClosedTask
            Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -InputObject $definition -Force:$false | Out-Null
            $status = 'installed'
        } else {
            Assert-SafeTask $existing $expectedCurrentInterval
            $status = 'already_installed'
        }
    }
    'Update' {
        Assert-SafeTask $existing $expectedCurrentInterval
        # Changing the scheduled action must never resurrect legacy v1
        # accounting or proceed over unknown/active fixture evidence.
        [void](Get-ValidatedSyntheticArtifacts $null)
        $definition = New-ClosedTask
        Set-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $definition.Actions -Trigger $definition.Triggers -Settings $definition.Settings -Principal $definition.Principal | Out-Null
        $status = 'updated'
    }
    'Remove' {
        Assert-SafeTask $existing $expectedCurrentInterval
        if (Test-Path -LiteralPath $syntheticRetiredRoot) {
            throw 'acq2b_retired_fixture_requires_review'
        }
        $gate = Acquire-SyntheticTeardownGate
        $retired = $false
        try {
            $live = Get-ExactTask
            Assert-SafeTask $live $expectedCurrentInterval
            if ([string]$live.State -eq 'Running') { throw 'acq2b_task_running' }
            $artifacts = @(Get-ValidatedSyntheticArtifacts $gate)
            $live = Get-ExactTask
            Assert-SafeTask $live $expectedCurrentInterval
            if ([string]$live.State -eq 'Running') { throw 'acq2b_task_running' }
            Wait-CiTeardownBarrier 'gate-held'
            # Close the admission path while keeping its guard INSIDE the
            # moved directory. Queued workers now fail ENOENT on the old path
            # and may not initialize a new root. No gate-release gap exists.
            Move-Item -LiteralPath $syntheticRoot -Destination $syntheticRetiredRoot -ErrorAction Stop
            $retired = $true
            Wait-CiTeardownBarrier 'retired'
            Unregister-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Confirm:$false
            if ($null -ne (Get-ExactTask)) { throw 'acq2b_remove_unverified' }
            Remove-VerifiedSyntheticFixture $artifacts
            $retired = $false
            $status = 'removed'
        } catch {
            if ($retired) {
                # Before task removal, reverse retirement with journal intact.
                # After removal, keep a CLOSED directory and fail explicitly;
                # never resurrect a partially dismantled execution root.
                if ($null -ne (Get-ExactTask)) {
                    Move-Item -LiteralPath $syntheticRetiredRoot -Destination $syntheticRoot -ErrorAction Stop
                    $retired = $false
                } else {
                    throw ('acq2b_closed_teardown_incomplete_task_absent: ' + $_.Exception.Message)
                }
            }
            throw
        } finally {
            # Only release a gate still under the original installed root.
            # A closed/uncertain retirement remains fail-closed.
            if (-not $retired -and (Test-Path -LiteralPath $gate)) {
                Assert-PlainDirectory $gate
                Remove-Item -LiteralPath $gate -Force -ErrorAction Stop
            }
        }
    }
}
$afterTask = Get-ExactTask
if ($Mode -eq 'Remove') {
    if ($null -ne $afterTask) { throw 'acq2b_remove_unverified' }
} else {
    if ($Mode -eq 'InspectDisabledLegacy') {
        Assert-SafeTask $afterTask $IntervalMinutes $true $true
    } else {
        Assert-SafeTask $afterTask $IntervalMinutes ($Mode -in @('InspectDisabledRecovery','MigrateDisabledHeadless'))
    }
}
$after = Get-OtherTaskInventoryDigest
if ($before -cne $after) { throw 'acq2b_production_task_inventory_changed' }
[ordered]@{
    version = 'scheduled-acquisition-windows-task-management-v1'
    mode = $Mode
    status = $status
    taskName = $taskName
    triggerType = if ($Mode -eq 'Remove') { $null } else { 'Daily' }
    configuredIntervalMinutes = if ($Mode -eq 'Remove') { $null } else { $IntervalMinutes }
    repetitionDuration = if ($Mode -eq 'Remove') { $null } else { $repetitionDuration }
    lifetimeUnbounded = if ($Mode -eq 'Remove') { $null } else { $true }
    syntheticFixtureAbsent = if ($Mode -eq 'Remove') { -not (Test-Path -LiteralPath $syntheticRoot) } else { $null }
    recoveryOnly = ($Mode -in @('InspectDisabledRecovery','InspectDisabledLegacy'))
    migrationOnly = ($Mode -eq 'MigrateDisabledHeadless')
    preTaskXmlSha256 = if ($Mode -eq 'MigrateDisabledHeadless') { $preXmlSha256 } else { $null }
    postTaskXmlSha256 = if ($Mode -eq 'MigrateDisabledHeadless') { $postXmlSha256 } else { $null }
    taskXmlSha256 = if ($Mode -in @('InspectDisabledLegacy','InspectDisabledRecovery')) { Get-XmlDigest (Get-ExactTaskXml) } else { $null }
    otherTaskInventoryUnchanged = $true
    otherTaskInventoryDigest = $after
    providerCalls = 0
    productionTaskMutationAuthorized = $false
} | ConvertTo-Json -Compress -Depth 5
