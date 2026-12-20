#Requires -Version 7
# This job gets its own ephemeral Windows VM. Nothing is unregistered,
# and the Windows CLI tests use a private Docker config on that VM.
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
$originalPath = $env:Path
$originalConfig = $env:DOCKER_CONFIG
Push-Location src-tauri
try {
    $build = cargo test --lib --locked --no-run --message-format=json
    if ($LASTEXITCODE) { throw 'Integration test build failed' }
    $exe = @($build | ForEach-Object { ConvertFrom-Json -InputObject $_ } |
        Where-Object { $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'pier_lib' -and $_.executable } |
        ForEach-Object { $_.executable })
    if ($exe.Count -ne 1) { throw "Expected one test executable, got $($exe.Count)" }
    $runner = $exe[0]
    # Hide preinstalled Docker binaries in this process only.
    $env:DOCKER_CONFIG = Join-Path $env:RUNNER_TEMP 'Pier test config'
    $env:Path = ($originalPath.Split(';') | Where-Object {
        $_ -and !(Test-Path -LiteralPath ($_.Trim('"') + '\docker.exe'))
    }) -join ';'
    if (Get-Command docker.exe -ErrorAction SilentlyContinue) { throw 'Expected no CLI on PATH' }
    $env:PIER_TEST_INTERRUPT_CLI = '1'
    & $runner cli::tests::real_windows_cli --exact --ignored --nocapture
    if ($LASTEXITCODE -ne 87) { throw "Did not reach the CLI interruption point ($LASTEXITCODE)" }
    $env:PIER_TEST_INTERRUPT_CLI = $null
    $folder = Join-Path $env:LOCALAPPDATA 'Programs\PierCLI'
    $binary = Join-Path $folder 'docker.exe'
    $created = (Get-Item -LiteralPath $binary).LastWriteTimeUtc
    & $runner cli::tests::real_windows_cli --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'Windows CLI installation failed' }
    if ((Get-Item -LiteralPath $binary).LastWriteTimeUtc -ne $created) { throw 'CLI was replaced on retry' }
    Write-Output 'Verified Windows CLI recovery after process exit before PATH publication'
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($userPath.Split(';') -notcontains $folder) { throw 'User PATH is missing the new CLI' }
    $env:Path += ';' + $folder
    if ((Get-Command docker.exe).Source -ne (Join-Path $folder 'docker.exe')) { throw 'Wrong CLI on PATH' }
    docker.exe --version
    if ($LASTEXITCODE -or (docker.exe context show) -ne 'default') { throw 'Unexpected CLI or default context' }

    # Stop the process after successful import and before the WSL ID is saved.
    $env:PIER_TEST_INTERRUPT_IMPORT = '1'
    & $runner tests::real_first_run --exact --ignored --nocapture
    if ($LASTEXITCODE -ne 86) { throw "Did not reach the import interruption point ($LASTEXITCODE)" }
    $env:PIER_TEST_INTERRUPT_IMPORT = $null
    function Get-PierTestRegistration {
        Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' |
            Where-Object { $_.GetValue('DistributionName') -eq 'pier-engine' } |
            ForEach-Object { $_.PSChildName + '|' + $_.GetValue('BasePath') }
    }
    $registered = Get-PierTestRegistration
    if (!$registered) { throw 'No registered disk at interruption point' }
    Write-Output 'Verified process exit after WSL import with no registration ID committed'
    & $runner tests::real_first_run --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'First-run integration test failed' }
    if ((Get-PierTestRegistration) -ne $registered) { throw 'Recovery replaced the WSL registration or disk' }
    Write-Output 'Verified recovery in a new process on the same WSL registration and disk'
    wsl.exe --version
    if ($LASTEXITCODE) { throw 'WSL is unavailable after setup' }
    $distros = @(wsl.exe -l -q)
    if ($LASTEXITCODE -or $distros.Count -ne 1 -or $distros[0].Trim() -ne 'pier-engine') {
        throw 'Expected only pier-engine, without an extra default distro'
    }
    Write-Output 'Verified WSL installation with pier-engine as the only distribution'
    $env:PIER_TEST_DISTRO = 'pier-engine'
    $env:PIER_TEST_IMAGE = 'pier-test:local'
    & $runner bridge::real_docker_bridge --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'Real Windows CLI bridge tests failed' }
    # Let the real wizard-created guest stop naturally before measuring the
    # first CLI call. The same test then runs and removes a container,
    # observes the idle monitor and measures a second cold wake.
    $env:PIER_TEST_MANAGED = '1'
    $env:PIER_BENCH_DISTRO = $env:PIER_TEST_DISTRO
    $env:PIER_BENCH_ROUND = '1'
    ../scripts/sample-wsl.ps1 baseline
    & $runner engine::benchmark::measure --exact --ignored --nocapture
    if ($LASTEXITCODE) { throw 'Managed engine idle and cold wake failed' }
    Write-Output 'Verified two cold starts through Pier and natural release of the entire WSL VM'
    if ((docker.exe context show) -ne 'default') { throw 'Test context changed' }
    $env:DOCKER_CONFIG = $originalConfig
    $env:Path = $originalPath
    if ((docker.exe context show) -ne $context -or
        (Get-ItemProperty -LiteralPath $startup -Name Pier -ErrorAction SilentlyContinue)) {
        throw 'Windows Docker context or sign-in preference changed'
    }
    Write-Output 'Verified managed engine, Docker pipe, unchanged Windows context and no login startup'
} finally {
    $env:PIER_TEST_INTERRUPT_CLI = $null
    $env:PIER_TEST_INTERRUPT_IMPORT = $null
    $env:DOCKER_CONFIG = $originalConfig
    $env:Path = $originalPath
    Pop-Location
}
