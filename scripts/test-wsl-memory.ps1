#Requires -Version 7
# Used only by wslconfig::tests::real_wsl2_memory_limits. WSL reads the
# profile at VM startup, so a separate distro on a developer PC is unsafe.
param([Parameter(Mandatory)][string]$Fixtures)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:PIER_RUNNER -ne 'github-hosted') {
    throw 'This test requires a disposable GitHub-hosted Windows runner.'
}

$env:WSL_UTF8 = '1'
$config = Join-Path $env:USERPROFILE '.wslconfig'
$name = "PierMemory-$PID"
$root = Join-Path $Fixtures 'root'
$archive = Join-Path $Fixtures 'alpine.tar.gz'
if ((Test-Path -LiteralPath $config) -or (Get-Process -Name vmmemWSL -ErrorAction SilentlyContinue)) {
    throw 'Expected an unused WSL VM and no existing .wslconfig'
}

# Use a small rootfs with cat. No Docker installation or memory stress needed.
$uri = 'https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/x86_64/alpine-minirootfs-3.22.2-x86_64.tar.gz'
Invoke-WebRequest $uri -OutFile $archive -MaximumRetryCount 3 -ConnectionTimeoutSeconds 20
if ((Get-FileHash -LiteralPath $archive).Hash -ne '412454ed98025ad9cd910d13f3d448b184e81502baa83180e89f98d0f13674be') {
    throw 'Unexpected Alpine rootfs digest'
}

function Get-GuestMemoryKiB {
    $lines = wsl.exe -d $name --cd / -e cat /proc/meminfo
    if ($LASTEXITCODE -or ($lines -join "`n") -notmatch 'MemTotal:\s+(\d+)\s+kB') {
        throw 'Could not read the running WSL 2 guest memory size'
    }
    return [long]$Matches[1]
}

function Restart-TestVM {
    $running = @(wsl.exe -l -q --running)
    if ($LASTEXITCODE -or $running.Count -ne 1 -or $running[0].Trim() -ne $name) {
        throw 'Expected only the test distro to be running'
    }
    wsl.exe --shutdown
    if ($LASTEXITCODE) { throw 'Could not shut down the test VM' }
}

wsl.exe --import $name $root $archive --version 2
if ($LASTEXITCODE) { throw 'Could not import the WSL 2 test distro' }
try {
    $baseline = Get-GuestMemoryKiB
    $default = $baseline
    Write-Output "WSL 2 default MemTotal=$baseline KiB"
    foreach ($test in @('two', 'four', 'reset')) {
        Copy-Item -LiteralPath (Join-Path $Fixtures $test) -Destination $config
        $before = Get-GuestMemoryKiB
        if ($before -ne $baseline) { throw 'A settings edit changed a running VM' }
        Restart-TestVM
        $actual = Get-GuestMemoryKiB
        Write-Output "WSL 2 $test before restart=$before KiB after restart=$actual KiB"
        if ($test -eq 'reset') {
            if ([Math]::Abs($actual - $default) -gt 64 * 1024) { throw 'The default limit was not restored' }
        } else {
            # MemTotal excludes memory reserved by the Linux kernel.
            $cap = if ($test -eq 'two') { 2 * 1024 * 1024 } else { 4 * 1024 * 1024 }
            if ($actual -gt $cap -or $actual -lt $cap * 0.85) { throw "Unexpected memory for $test" }
        }
        $baseline = $actual
    }
} finally {
    wsl.exe --unregister $name
    if (Test-Path -LiteralPath $config) { Remove-Item -LiteralPath $config }
    if ($LASTEXITCODE) { throw 'Could not remove the test distro' }
}
