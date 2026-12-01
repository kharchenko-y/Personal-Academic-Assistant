# ACQ-2B provider-free, pure StartBoundary contract. Dot-source only.
# Task Scheduler may restate one fixed instant using standard or daylight
# offsets. Accept only exact ISO-8601 offset form, same UTC instant, and a
# zone-derived offset explicitly admitted by the calling fixed task contract.
function Test-Acq2bStartBoundary {
    param(
        [AllowEmptyString()][string]$Actual,
        [string]$Expected,
        [TimeSpan[]]$PermittedOffsets
    )
    $format = 'yyyy-MM-ddTHH:mm:sszzz'
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $style = [Globalization.DateTimeStyles]::None
    # Reject missing offsets, Z, fractions, loose/local parsing and whitespace.
    $exactPattern = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2}$'
    if ($Actual -cnotmatch $exactPattern -or $Expected -cnotmatch $exactPattern) {
        return $false
    }
    $actualInstant = [DateTimeOffset]::MinValue
    $expectedInstant = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParseExact($Actual, $format, $culture, $style, [ref]$actualInstant) -or
        -not [DateTimeOffset]::TryParseExact($Expected, $format, $culture, $style, [ref]$expectedInstant)) {
        return $false
    }
    if ($actualInstant.UtcDateTime.Ticks -ne $expectedInstant.UtcDateTime.Ticks) {
        return $false
    }
    foreach ($offset in $PermittedOffsets) {
        if ($actualInstant.Offset -eq $offset) { return $true }
    }
    return $false
}
