#Requires -Version 7
# This job gets its own ephemeral Windows VM. Nothing is unregistered,
# and no real user profile, Windows Docker context or other WSL VM is used.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:PIER_RUNNER -ne 'github-hosted') {
    throw 'Only run this test on a new GitHub-hosted Windows VM'
}
$env:WSL_UTF8 = '1'
$startup = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if ((Get-Process -Name pier -ErrorAction SilentlyContinue) -or
    (Test-Path "$env:APPDATA\dev.pier.app") -or
    (Get-ItemProperty -LiteralPath $startup -Name Pier -ErrorAction SilentlyContinue) -or
    (Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue |
        Where-Object { $_.GetValue('DistributionName') })) {
    throw 'A clean profile with no WSL distributions is required'
}
Write-Output 'Verified fresh Windows profile without Pier, login entry or Linux distributions'
docker.exe --version
if ($LASTEXITCODE) { throw 'Windows Docker CLI required' }
$context = docker.exe context show
if ($LASTEXITCODE) { throw 'Cannot check original Windows context' }
Push-Location src-tauri
try {
    cargo test --lib --locked tests::real_first_run -- --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'First-run integration test failed' }
    wsl.exe --version
    if ($LASTEXITCODE) { throw 'WSL is unavailable after setup' }
    $distros = @(wsl.exe -l -q)
    if ($LASTEXITCODE -or $distros.Count -ne 1 -or $distros[0].Trim() -ne 'pier-engine') {
        throw 'Expected only pier-engine, without an extra default distro'
    }
    Write-Output 'Verified WSL installation with pier-engine as the only distribution'
    $env:PIER_TEST_DISTRO = 'pier-engine'
    $env:PIER_TEST_IMAGE = 'pier-test:local'
    cargo test --lib --locked bridge::real_docker_bridge -- --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'Real Windows CLI bridge tests failed' }
    # Let the real wizard-created guest stop naturally before measuring the
    # first CLI call. The same test then runs and removes a container,
    # observes the idle monitor and measures a second cold wake.
    $env:PIER_TEST_MANAGED = '1'
    $env:PIER_BENCH_DISTRO = $env:PIER_TEST_DISTRO
    $env:PIER_BENCH_ROUND = '1'
    ../scripts/sample-wsl.ps1 baseline
    cargo test --lib --locked engine::benchmark::measure -- --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'Managed engine idle and cold wake failed' }
    Write-Output 'Verified two cold starts through Pier and natural release of the entire WSL VM'
    if ((docker.exe context show) -ne $context -or
        (Get-ItemProperty -LiteralPath $startup -Name Pier -ErrorAction SilentlyContinue)) {
        throw 'Windows Docker context or sign-in preference changed'
    }
    Write-Output 'Verified managed engine, Docker pipe, unchanged Windows context and no login startup'
} finally {
    Pop-Location
}
