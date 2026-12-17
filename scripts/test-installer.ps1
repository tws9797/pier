#Requires -Version 7
# This runs real per-user NSIS installers. Only use a fresh hosted Windows runner.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:PIER_RUNNER -ne 'github-hosted') {
    throw 'This test requires a disposable GitHub-hosted Windows runner.'
}
$dir = Join-Path $env:LOCALAPPDATA 'Pier'
$exe = Join-Path $dir 'pier.exe'
$uninstaller = Join-Path $dir 'uninstall.exe'
$apps = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Pier'
$startup = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$data = Join-Path $env:APPDATA 'dev.pier.app'
$config = Join-Path $data 'config.json'
$note = Join-Path $data 'docker-context'
foreach ($path in @($dir, $apps, $data, 'HKCU:\Software\Pier\Pier')) {
    if (Test-Path -LiteralPath $path) { throw "Expected a clean runner. Found $path" }
}
if ((Get-Process -Name pier -ErrorAction SilentlyContinue) -or
    (Get-ItemProperty -LiteralPath $startup -Name Pier -ErrorAction SilentlyContinue)) {
    throw 'Pier is already in use'
}

$version = (Get-Content -Raw src-tauri/tauri.conf.json | ConvertFrom-Json).version
$candidate = (Resolve-Path "src-tauri/target/candidate/Pier_$($version)_x64-setup.exe").Path
$binary = 'src-tauri/target/x86_64-pc-windows-msvc/release/pier.exe'
$previous = Join-Path $env:RUNNER_TEMP 'Pier_0.1.12_x64-setup.exe'
Invoke-WebRequest 'https://github.com/tws9797/pier/releases/download/v0.1.12/Pier_0.1.12_x64-setup.exe' -OutFile $previous
if ((Get-FileHash $previous).Hash -ne '87fcdc7f36add7a48bc868a9d27af934aecb8c84cdb8cf5112ef6ff2c9523721') {
    throw 'Unexpected 0.1.12 installer digest'
}

function Invoke-PierSetup([string]$Installer, [string]$Arguments) {
    $process = Start-Process -FilePath $Installer -ArgumentList $Arguments -WindowStyle Hidden -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "$Installer exited with $($process.ExitCode)" }
}

# Tauri sets the bundle marker while packaging NSIS and restores the
# standalone build afterwards. Latin-1 preserves every byte one-to-one.
function Get-PierNsisHash([string]$Path) {
    $encoding = [Text.Encoding]::Latin1
    $bytes = $encoding.GetString([IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Path)))
    $marker = '__TAURI_BUNDLE_TYPE_VAR_UNK'
    $index = $bytes.IndexOf($marker, [StringComparison]::Ordinal)
    if ($index -lt 0 -or $index -ne $bytes.LastIndexOf($marker, [StringComparison]::Ordinal)) {
        throw 'Expected one Tauri bundle marker in the standalone binary'
    }
    $expected = $encoding.GetBytes($bytes.Replace($marker, '__TAURI_BUNDLE_TYPE_VAR_NSS'))
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($expected))
}

function Assert-PierInstalled([string]$Expected) {
    if ((Get-ItemPropertyValue $apps DisplayVersion) -ne $Expected -or
        (Get-Item $exe).VersionInfo.ProductVersion -ne $Expected -or
        !(Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        throw "Expected an installed copy of Pier $Expected"
    }
    if ($Expected -eq $version) {
        if ((Get-FileHash $exe).Hash -ne (Get-PierNsisHash $binary)) {
            throw 'The installed binary differs from the expected NSIS build'
        }
        if ((Get-FileHash "$dir\LICENSE.txt").Hash -ne (Get-FileHash LICENSE).Hash) {
            throw 'The installed license differs from LICENSE'
        }
    }
    Write-Output "Verified installed Pier $Expected and its Windows registration"
}

function Uninstall-PierTestCopy {
    Invoke-PierSetup $uninstaller '/S'
    if ((Test-Path $exe) -or (Test-Path $apps) -or (Test-Path $uninstaller) -or
        (Get-ItemProperty -LiteralPath $startup -Name Pier -ErrorAction SilentlyContinue)) {
        throw 'Uninstall left a binary, registration or start-up entry'
    }
    Write-Output 'Verified uninstall'
}

Invoke-PierSetup $candidate '/S /NS'
Assert-PierInstalled $version
Uninstall-PierTestCopy
Invoke-PierSetup $previous '/S /NS'
Assert-PierInstalled '0.1.12'
New-Item -ItemType Directory -Path $data -Force | Out-Null
'{"distro":"Pier Test","keepRunning":true}' | Set-Content -LiteralPath $config -NoNewline
'previous-test-context' | Set-Content -LiteralPath $note -NoNewline
$saved = (Get-FileHash $config, $note).Hash -join ','
if (!(Test-Path $startup)) { New-Item -Path $startup -Force | Out-Null }
$command = '"{0}" --hidden' -f $exe
Set-ItemProperty -LiteralPath $startup -Name Pier -Value $command
Invoke-PierSetup $candidate '/S /NS /UPDATE'
Assert-PierInstalled $version
if ((Get-ItemPropertyValue $startup Pier) -ne $command -or
    ((Get-FileHash $config, $note).Hash -join ',') -ne $saved) {
    throw 'Upgrade changed settings, previous Docker context or start-up entry'
}
Write-Output 'Verified settings, previous Docker context and start-up entry after upgrade'
Uninstall-PierTestCopy
if (((Get-FileHash $config, $note).Hash -join ',') -ne $saved) {
    throw 'Default uninstall removed user settings or previous Docker context'
}
Write-Output 'Verified default uninstall retained user data'
