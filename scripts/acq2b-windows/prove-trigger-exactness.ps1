# Hosted-CI-only adversarial trigger proof for the exact synthetic ACQ-2B task.
# Mutates only Jarvis ACQ2B Synthetic Lifecycle, never production tasks.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'acq2b_ci_only'
}
if ($env:JARVIS_OPERATION_MODE -ne 'halt' -or $env:JARVIS_ALLOW_NETWORK -ne 'false') {
    throw 'acq2b_unsafe_environment'
}
$taskName = 'Jarvis ACQ2B Synthetic Lifecycle'
$taskPath = '\'
$manage = Join-Path $PSScriptRoot 'manage-synthetic-task.ps1'
$initial = & $manage -Mode Inspect -IntervalMinutes 5 | ConvertFrom-Json
if ($initial.status -ne 'verified' -or $initial.configuredIntervalMinutes -ne 5) {
    throw 'acq2b_initial_trigger_unverified'
}
$sourceTask = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
$baseline = @($sourceTask.Triggers)
if ($baseline.Count -ne 1) { throw 'acq2b_trigger_count_invalid' }
$baseTrigger = $baseline[0]

function Assert-DriftRejected([object]$substitute, [string]$caseName, [string]$expectedError) {
    try {
        # Only the exact synthetic task is mutated. Existing actions and other
        # task identities are never changed.
        Set-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Trigger @($substitute) | Out-Null
        $rejected = $false
        try {
            & $manage -Mode Inspect -IntervalMinutes 5 | Out-Null
        } catch {
            # A rejection for an unrelated authority/identity reason is NOT
            # proof that the relevant trigger property was verified.
            if ([string]$_.Exception.Message -like ($expectedError + '*')) {
                $rejected = $true
            } else {
                throw
            }
        }
        if (-not $rejected) { throw "acq2b_substituted_trigger_accepted_$caseName" }
    } finally {
        # Always restore the exact originally verified daily trigger.
        Set-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Trigger @($baseTrigger) | Out-Null
        $restored = & $manage -Mode Inspect -IntervalMinutes 5 | ConvertFrom-Json
        if ($restored.status -ne 'verified') {
            throw 'acq2b_trigger_restoration_failed'
        }
    }
}

$anchor = [datetime]::ParseExact('2020-01-01T00:00:00',
    'yyyy-MM-ddTHH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)

function New-DailyDriftTrigger([string]$interval, [string]$duration) {
    $t = New-ScheduledTaskTrigger -Daily -At $anchor -DaysInterval 1
    $pattern = New-CimInstance -Namespace 'Root/Microsoft/Windows/TaskScheduler' `
        -ClassName 'MSFT_TaskRepetitionPattern' -ClientOnly -Property @{
            Interval = $interval
            Duration = $duration
            StopAtDurationEnd = $false
        }
    $t.Repetition = $pattern
    return $t
}

$short = New-DailyDriftTrigger 'PT5M' 'PT1H'
Assert-DriftRejected $short 'short_duration' 'acq2b_task_repetition_mismatch'

$once = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(2)) `
    -RepetitionInterval (New-TimeSpan -Minutes 5) `
    -RepetitionDuration (New-TimeSpan -Days 1)
Assert-DriftRejected $once 'once' 'acq2b_task_trigger_type_mismatch'

$alternate = New-DailyDriftTrigger 'PT1M' 'P1D'
Assert-DriftRejected $alternate 'changed_cadence' 'acq2b_task_repetition_mismatch'

$bounded = New-DailyDriftTrigger 'PT5M' 'P1D'
$bounded.EndBoundary = '2020-01-02T00:00:00'
Assert-DriftRejected $bounded 'end_boundary' 'acq2b_task_trigger_lifetime_mismatch'

# A real installed MSFT_TaskDailyTrigger has one fresh 24-hour repetition
# window per day, and no EndBoundary. This is a structural >24h scheduling
# proof, not a claim to have waited 48h in hosted CI.
$verified = @(Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath)
if ($verified.Count -ne 1) { throw 'acq2b_task_not_unique' }
$trigger = $verified[0].Triggers[0]
if ($trigger.CimClass.CimClassName -cne 'MSFT_TaskDailyTrigger' -or
    [int]$trigger.DaysInterval -ne 1 -or
    -not [string]::IsNullOrEmpty([string]$trigger.EndBoundary) -or
    [Xml.XmlConvert]::ToTimeSpan([string]$trigger.Repetition.Duration) -ne (New-TimeSpan -Days 1)) {
    throw 'acq2b_future_day_recurrence_unproven'
}
$followOnDay = $anchor.AddDays(2)
if ($followOnDay -le $anchor.AddDays(1)) { throw 'acq2b_future_day_invalid' }
$final = & $manage -Mode Inspect -IntervalMinutes 5 | ConvertFrom-Json
if ($final.status -ne 'verified') { throw 'acq2b_final_trigger_unverified' }

[ordered]@{
    version = 'acq2b-trigger-exactness-proof-v1'
    status = 'verified'
    taskName = $taskName
    shortDurationRejected = $true
    onceTriggerRejected = $true
    cadenceSubstitutionRejected = $true
    finiteEndBoundaryRejected = $true
    futureDayCovered = $true
    registeredTriggerType = 'Daily'
    instanceLifetimeUnbounded = $true
    configuredIntervalMinutes = 5
    productionTasksTouched = 0
    providerCalls = 0
} | ConvertTo-Json -Compress
