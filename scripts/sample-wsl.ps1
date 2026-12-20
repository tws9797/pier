#Requires -Version 7
# Observe the Windows side only. Listing distro state does not enter the guest.
param([ValidateSet('ready','busy','released','baseline')][string]$Phase)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:PIER_RUNNER -ne 'github-hosted') {
    throw 'Requires an isolated hosted Windows VM'
}
$clock = [Diagnostics.Stopwatch]::StartNew()
$managed = $env:PIER_TEST_MANAGED -eq '1'
$observing = $Phase -in 'released','baseline'
$seconds = if ($observing) { 0,5,10,15,20,30,45,60,75,90,105,120 } else { 0,1,2 }
foreach ($second in $seconds) {
    $wait = $second * 1000 - $clock.ElapsedMilliseconds
    if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
    # --list --running can fail on an empty list. Confirm guest states
    # explicitly on this English Windows image before counting a release.
    $table = @(wsl.exe --list --verbose)
    if ($LASTEXITCODE) { throw 'Could not list WSL distributions' }
    $states = @{}
    foreach ($line in $table) {
        if ($line -match '^\s*\*?\s*(pier-engine|pier-debian-bench)\s+(Running|Stopped|Stopping)\s+2\s*$') {
            $states[$Matches[1]] = $Matches[2]
        }
    }
    $expected = if ($managed) { 1 } else { 2 }
    if ($states.Count -ne $expected -or !$states.ContainsKey($env:PIER_BENCH_DISTRO)) {
        throw "Unexpected WSL states: $table"
    }
    $running = @($states.Keys | Where-Object { $states[$_] -ne 'Stopped' })
    if ($running | Where-Object { $_ -ne $env:PIER_BENCH_DISTRO }) {
        throw 'Cannot isolate the current distro'
    }
    $vm = @(Get-Process -Name vmmemWSL,vmmem -ErrorAction SilentlyContinue)
    if ($vm.Count -gt 1) { throw 'Multiple memory consumers' }
    $ws = 0
    $cpu = 'NA'
    if ($vm.Count) {
        $ws = [math]::Round($vm[0].WorkingSet64 / 1KB)
        if ($null -ne $vm[0].CPU) { $cpu = [math]::Round($vm[0].CPU * 1000) }
        $vm[0].Dispose()
    }
    if (!$observing -and (!$ws -or !$running.Count)) { throw 'No active WSL sample' }
    "PIER_BENCH phase=$Phase sec=$second running=$($running.Count) vm=$($vm.Count) ws_kib=$ws cpu_ms=$cpu"
    if ($Phase -eq 'baseline' -and !$vm.Count -and !$running.Count) { break }
}
if ($managed -and $observing -and ($vm.Count -or $running.Count)) {
    throw 'The dedicated engine did not return the idle VM to Windows within 120 seconds'
}
