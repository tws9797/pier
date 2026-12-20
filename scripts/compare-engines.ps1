#Requires -Version 7
# Hosted-only A/B experiment. Both disks and every VM reset belong to
# this job. Never run on a workstation or on a self-hosted runner.
param([Parameter(Mandatory)][ValidateSet('prepare','first','second','cold')][string]$Stage)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:PIER_RUNNER -ne 'github-hosted' -or
    (Get-CimInstance Win32_OperatingSystem).ProductType -ne 3 -or
    (Test-Path "$env:USERPROFILE\.wslconfig") -or (Get-Process -Name pier -ErrorAction SilentlyContinue)) {
    throw 'Expected a fresh GitHub-hosted Windows Server VM'
}
$env:WSL_UTF8 = '1'
$root = Join-Path $env:RUNNER_TEMP 'pier-comparison'
$names = @('pier-engine', 'pier-debian-bench')
function Assert-BenchmarkVM {
    $entries = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue |
        Where-Object { $_.GetValue('DistributionName') })
    foreach ($item in $entries) {
        $name = $item.GetValue('DistributionName')
        $disk = [string]$item.GetValue('BasePath')
        if ($names -notcontains $name -or $disk.Replace('\\?\','').TrimEnd('\') -ne (Join-Path $root $name)) {
            throw 'Unexpected WSL registration'
        }
    }
    if ($Stage -ne 'prepare' -and $entries.Count -ne 2) { throw 'Expected both benchmark disks' }
}
function Reset-BenchmarkVM {
    # Shutdown is asynchronous on some runner images. Do not start the
    # stopwatch until both the guest and its host process have gone away.
    foreach ($wait in 10,30,90) {
        Assert-BenchmarkVM
        wsl.exe --shutdown
        if ($LASTEXITCODE) { throw 'Cannot shut down the benchmark VM' }
        for ($i = 0; $i -lt $wait; $i++) {
            Start-Sleep -Seconds 1
            $vm = @(Get-Process -Name vmmemWSL,vmmem -ErrorAction SilentlyContinue)
            if (!$vm.Count) {
                $table = @(wsl.exe --list --verbose)
                if (!$LASTEXITCODE -and ($table -match '\sStopped\s+2\s*$') -and !($table -match '\sRunning\s+2\s*$')) {
                    return
                }
            }
            foreach ($process in $vm) {
                if ($i -eq $wait-1) {
                    "Waiting for $($process.ProcessName) pid=$($process.Id) workingSet=$($process.WorkingSet64)"
                }
                $process.Dispose()
            }
        }
        wsl.exe --list --verbose
    }
    throw 'WSL did not fully exit'
}
function Invoke-Guest([string]$Script) {
    wsl.exe -d $name -u root --cd $root -e sh -c ($Script.Replace([string][char]13, ''))
    if ($LASTEXITCODE) { throw "$name command failed ($LASTEXITCODE)" }
}
function Get-VerifiedFile($Url, $Digest, $File) {
    $path = Join-Path $root $File
    Invoke-WebRequest -Uri $Url -OutFile $path -MaximumRetryCount 3 -ConnectionTimeoutSeconds 20
    if ((Get-FileHash -LiteralPath $path).Hash -ne $Digest) { throw "$File hash mismatch" }
    "PIER_BENCH file=$File bytes=$((Get-Item -LiteralPath $path).Length)"
}
Assert-BenchmarkVM
if ($Stage -eq 'prepare') {
    if ((Test-Path $root) -or (Get-Process -Name vmmemWSL,vmmem -ErrorAction SilentlyContinue)) {
        throw 'Expected an unused WSL VM'
    }
    New-Item -ItemType Directory -Path $root | Out-Null
    wsl.exe --version
    if ($LASTEXITCODE) { throw 'Missing WSL' }
    docker.exe --version
    if ($LASTEXITCODE) { throw 'Missing Windows Docker CLI' }
    # Pin both benchmark roots independently of the current wizard default.
    Get-VerifiedFile 'https://dl-cdn.alpinelinux.org/alpine/v3.25/releases/x86_64/alpine-minirootfs-3.25.1-x86_64.tar.gz' 'b1382140c8e6c1b83d2aa7a1e2f1ea96d049110e9e75f79ea64af63ec0fa5a53' 'alpine.tar.gz'
    Get-VerifiedFile 'https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts/487d9833dca11a746bb161bf9c7d7277a17c41b3/trixie/slim/oci/blobs/rootfs.tar.gz' '95e67d9a68c49a4851abf3fb57c4ce47e2062edebb16dd0a4bd711b40f37a13b' 'debian.tar.gz'
    Get-VerifiedFile 'https://download.docker.com/linux/debian/gpg' '1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570' 'docker.asc'
    foreach ($name in $names) {
        $alpine = $name -eq $names[0]
        $file = if ($alpine) { 'alpine.tar.gz' } else { 'debian.tar.gz' }
        $script = if ($alpine) { 'src-tauri/src/provision.sh' } else { 'scripts/bench-debian.sh' }
        $clock = [Diagnostics.Stopwatch]::StartNew()
        wsl.exe --import $name (Join-Path $root $name) (Join-Path $root $file) --version 2
        if ($LASTEXITCODE) { throw "Could not import $name" }
        Invoke-Guest (Get-Content -Raw $script)
        "PIER_BENCH setup=$name install_ms=$($clock.ElapsedMilliseconds)"
        Reset-BenchmarkVM
        if ($alpine) { Invoke-Guest '/usr/local/sbin/pier-docker start' }
        else {
            Invoke-Guest 'test "$(cat /proc/1/comm)" = systemd && systemctl start docker && systemctl is-active docker'
        }
        # Preload the very same offline image. No registry access in a timed run.
        Invoke-Guest @'
set -eu
cat /etc/os-release
echo "PIER_BENCH init=$(cat /proc/1/comm) engine=$(docker version --format "{{.Server.Version}}") compose=$(docker compose version --short)"
test "$(docker version --format "{{.Server.Version}}")" = 29.10.2
docker compose version --short | grep -xE 'v?5\.8\.1'
docker buildx version | grep -E ' v?0\.39\.1( |$)'
docker import alpine.tar.gz pier-bench:local
docker run --rm --network none pier-bench:local true
sync
echo "PIER_BENCH root_used_kib=$(df -k / | awk 'END {print $3}')"
'@
        Reset-BenchmarkVM
        $vhd = Join-Path $root "$name\ext4.vhdx"
        "PIER_BENCH disk=$name bytes=$((Get-Item -LiteralPath $vhd).Length)"
    }
    return
}

Push-Location src-tauri
try {
    if ($Stage -eq 'first') {
        cargo test --lib --locked tests::real_alpine_upgrade -- --exact --ignored --nocapture
        if ($LASTEXITCODE) { throw 'Legacy Alpine compatibility check failed' }
    }
    # Alternate the order. Two full lifecycle trials, three extra cold boots.
    $rounds = switch ($Stage) { first { 1 } second { 2 } cold { 3..5 } }
    foreach ($round in $rounds) {
        $order = if ($round % 2) { $names } else { $names[1], $names[0] }
        foreach ($name in $order) {
            Reset-BenchmarkVM
            $env:PIER_BENCH_DISTRO = $name
            $env:PIER_BENCH_ROUND = $round
            "PIER_BENCH distro=$name round=$round"
            cargo test --lib --locked engine::benchmark::measure -- --exact --ignored --nocapture
            if ($LASTEXITCODE) { throw "Measurement failed for $name in round $round" }
        }
    }
} finally {
    Pop-Location
}
