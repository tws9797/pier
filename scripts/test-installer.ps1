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
$sessions = Join-Path $env:LOCALAPPDATA 'dev.pier.app/diagnostics/sessions.json'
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

# Extract the icon Windows displays, including the NSIS stub's own resources.
function Assert-PierIcons {
    Add-Type -AssemblyName System.Drawing
    $source = (Resolve-Path 'src-tauri/icons/icon.ico').Path
    $html = Get-Content -LiteralPath 'dist/index.html' -Raw
    if ($html -notmatch '<link rel="icon"[^>]*href="(/assets/[^"]+\.ico)"' -or
        (Get-FileHash -LiteralPath "dist$($Matches[1])").Hash -ne (Get-FileHash -LiteralPath $source).Hash) {
        throw 'The browser icon differs from the desktop icon'
    }
    foreach ($file in $candidate, $exe, $uninstaller) {
        $actual = [Drawing.Icon]::ExtractAssociatedIcon($file)
        $reference = [Drawing.Icon]::new($source, $actual.Size)
        $a = $actual.ToBitmap()
        $b = $reference.ToBitmap()
        try {
            for ($y = 0; $y -lt $a.Height; $y++) {
                for ($x = 0; $x -lt $a.Width; $x++) {
                    if ($a.GetPixel($x, $y).ToArgb() -ne $b.GetPixel($x, $y).ToArgb()) {
                        throw "Unexpected icon in $file at ($x, $y)"
                    }
                }
            }
        } finally {
            $a.Dispose()
            $b.Dispose()
            $reference.Dispose()
            $actual.Dispose()
        }
    }
    Write-Output 'Verified browser, application, installer and uninstaller icons'
}

function Assert-PierLoginDisabled([string]$Scenario) {
    if ((Test-Path -LiteralPath $startup) -and
        (Get-Item -LiteralPath $startup).GetValueNames() -contains 'Pier') {
        throw "$Scenario enabled sign-in startup without consent"
    }
    Write-Output "Verified sign-in startup stays off after $Scenario"
}

function Uninstall-PierTestCopy {
    Invoke-PierSetup $uninstaller '/S'
    if ((Test-Path $exe) -or (Test-Path $apps) -or (Test-Path $uninstaller) -or
        (Get-ItemProperty -LiteralPath $startup -Name Pier -ErrorAction SilentlyContinue)) {
        throw 'Uninstall left a binary, registration or start-up entry'
    }
    Write-Output 'Verified uninstall'
}

# Only on this disposable runner. Network events include short-lived and
# blocked connections that a poll of the TCP table would miss. The old
# version is a positive control for both the observer and the network.
auditpol.exe /set '/subcategory:Filtering Platform Connection' /success:enable /failure:enable
if ($LASTEXITCODE) { throw 'Could not audit connections' }
auditpol.exe /set '/subcategory:Process Creation' /success:enable
if ($LASTEXITCODE) { throw 'Could not audit app startup' }

function Test-PierNetwork([string]$Scenario, [switch]$Control, [switch]$TrayOnly) {
    $start = Get-Date
    $launch = @{ FilePath = $exe; PassThru = $true; WindowStyle = 'Hidden' }
    if ($TrayOnly) { $launch.ArgumentList = '--hidden' }
    $app = Start-Process @launch
    try {
        Start-Sleep -Seconds 20
        if ($app.HasExited) { throw "Pier exited during $Scenario" }
        if (!$Control) {
            $history = Get-Content -LiteralPath $sessions -Raw | ConvertFrom-Json
            if ($history[0].pid -ne $app.Id -or $history[0].outcome -ne 'running' -or
                $history[0].hidden -ne $TrayOnly.IsPresent) {
                throw "Missing session for $Scenario"
            }
            # The preceding candidate was force-closed by the finally block.
            if ($TrayOnly) {
                if ($history[1].outcome -ne 'interrupted' -or $history[1].hidden -ne $false) {
                    throw 'A killed desktop session was not identified on tray startup'
                }
                Write-Output 'Verified interrupted desktop session on tray startup'
            }
        }
        $tree = @{ [long]$app.Id = 'pier.exe' }
        # A short-lived WSL query can finish and its PID be reused during
        # the observation window. Keep startup evidence separate from the
        # current PID owners used to attribute later connections.
        $started = @{}
        $observed = @{}
        $filter = @{ LogName = 'Security'; Id = 4688, 5156, 5157; StartTime = $start; EndTime = Get-Date }
        # Walk creation events in order, including children that already
        # exited. Log only aggregate counts, never addresses or command lines.
        Get-WinEvent -FilterHashtable $filter -Oldest -ErrorAction Stop | ForEach-Object {
            $fields = @{}
            foreach ($item in ([xml]$_.ToXml()).Event.EventData.Data) {
                $fields[$item.Name] = $item.InnerText
            }
            $processId = [long]$fields.ProcessId
            if ($_.Id -eq 4688) {
                $child = [long]$fields.NewProcessId
                if ($tree.ContainsKey($processId)) {
                    $name = [IO.Path]::GetFileName($fields.NewProcessName)
                    $tree[$child] = $name
                    $started[$name] = 1 + [int]$started[$name]
                } elseif ($child -ne $app.Id) {
                    $tree.Remove($child)
                }
            } elseif ($tree.ContainsKey($processId) -and $fields.Direction -eq '%%14593') {
                $image = $tree[$processId]
                if ([IO.Path]::GetFileName($fields.Application) -ieq $image) {
                    $observed[$image] = 1 + [int]$observed[$image]
                }
            }
        }
        $direct = [int]$observed['pier.exe']
        $webview = [int]$observed['msedgewebview2.exe']
        $other = [int]($observed.GetEnumerator() | Where-Object Key -notin @('pier.exe','msedgewebview2.exe') |
            Measure-Object Value -Sum).Sum
        Write-Output "$Scenario (20s) outbound events: Pier=$direct WebView2=$webview other children=$other"
        Write-Output "$Scenario child starts: WSL=$([int]$started['wsl.exe']) WebView2=$([int]$started['msedgewebview2.exe'])"
        if (!$TrayOnly -and !$started['msedgewebview2.exe']) { throw 'WebView2 did not start' }
        if (!$started['wsl.exe']) { throw 'Pier did not reach the WSL status check' }
        if ($Control) {
            if (!$direct) { throw 'Missing 0.1.12 update traffic. Network test is inconclusive.' }
        } elseif ($direct) {
            throw "Unexpected Pier connection during $Scenario"
        }
    } finally {
        if (!$app.HasExited) { $app.Kill($true); $app.WaitForExit() }
    }
}

Invoke-PierSetup $candidate '/S /NS'
Assert-PierInstalled $version
Assert-PierIcons
Assert-PierLoginDisabled 'clean install'
Test-PierNetwork 'Clean install'
Assert-PierLoginDisabled 'first launch'
Uninstall-PierTestCopy
Invoke-PierSetup $previous '/S /NS'
Assert-PierInstalled '0.1.12'
Test-PierNetwork '0.1.12 control' -Control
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
Test-PierNetwork 'Upgrade from 0.1.12'
Test-PierNetwork 'Tray startup after upgrade' -TrayOnly
if ((Get-ItemPropertyValue $startup Pier) -ne $command) {
    throw 'Launch changed an existing sign-in preference'
}
# The app may now remember that the fixture distro is missing. Compare
# uninstall with the state immediately before it, after these launches.
if ((Get-Content -Raw -LiteralPath $config | ConvertFrom-Json).autoCheckUpdates) {
    throw 'An upgrade unexpectedly enabled automatic checks'
}
$saved = (Get-FileHash $config, $note).Hash -join ','
Uninstall-PierTestCopy
if (((Get-FileHash $config, $note).Hash -join ',') -ne $saved) {
    throw 'Default uninstall removed user settings or previous Docker context'
}
Write-Output 'Verified default uninstall retained user data'

if ($env:GITHUB_REF -in 'refs/heads/test/0.3.0','refs/heads/test/1.0.0-rc.2') {
    $baseline = Join-Path $env:RUNNER_TEMP 'pier-0.2.0/src-tauri/target/candidate/Pier_0.2.0_x64-setup.exe'
    Invoke-PierSetup $baseline '/S /NS'
    Assert-PierInstalled '0.2.0'
    Assert-PierLoginDisabled '0.2.0 baseline installation'
    # Exercise the other upgrade path, including an opt-in preference
    # and the safety prompt for a previously missing target.
    '{"distro":"Pier Test","keepRunning":true,"requireChoice":true,"autoCheckUpdates":true}' |
        Set-Content -LiteralPath $config -NoNewline
    $saved = (Get-FileHash $config, $note).Hash -join ','
    Invoke-PierSetup $candidate '/S /NS /UPDATE'
    Assert-PierInstalled $version
    if (((Get-FileHash $config, $note).Hash -join ',') -ne $saved) {
        throw 'Upgrade from 0.2.0 changed the selected distro, preferences or context record'
    }
    Write-Output 'Verified upgrade from 0.2.0 with opt-in and missing target preserved'
    Assert-PierLoginDisabled 'upgrade with update checks enabled'
    Uninstall-PierTestCopy
}

function Test-PierRestartUpgrade([string]$FromVersion) {
    $baseline = Join-Path $env:RUNNER_TEMP "pier-$FromVersion/src-tauri/target/candidate/Pier_${FromVersion}_x64-setup.exe"
    Invoke-PierSetup $baseline '/S /NS'
    Assert-PierInstalled $FromVersion
    $settings = [ordered]@{ distro = 'Pier Test'; keepRunning = $true; requireChoice = $true }
    if ($FromVersion -eq '1.0.0-rc.1') { $settings['language'] = 'zh' }
    $settings | ConvertTo-Json -Compress | Set-Content -LiteralPath $config -NoNewline
    $saved = (Get-FileHash $config, $note).Hash -join ','
    # Use the same arguments as the updater. Wait for NSIS only because
    # its restarted child is expected to stay alive.
    $setup = Start-Process $candidate -ArgumentList '/P /R /UPDATE' -PassThru -WindowStyle Hidden
    if (!$setup.WaitForExit(90000) -or $setup.ExitCode -ne 0) { throw 'Update installer failed' }
    Assert-PierInstalled $version
    $deadline = (Get-Date).AddSeconds(30)
    $reopened = $false
    do {
        $running = @(Get-Process -Name pier -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)
        # The single-instance message window can appear before setup even
        # starts. Wait for the application window and this launch's journal.
        if ($running.Count -eq 1 -and $running[0].MainWindowHandle -and
            (Test-Path -LiteralPath $sessions) -and
            (Get-Content -LiteralPath $sessions -Raw | ConvertFrom-Json)[0].pid -eq $running[0].Id -and
            (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($running[0].Id) AND Name='msedgewebview2.exe'")) {
            $reopened = $true
            break
        }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    if (!$reopened) { throw 'Expected one reopened Pier window after update' }
    $app = $running[0]
    try {
        $sessionHash = (Get-FileHash -LiteralPath $sessions).Hash
        $second = Start-Process $exe -PassThru -WindowStyle Hidden
        if (!$second.WaitForExit(15000) -or $app.HasExited -or @(Get-Process -Name pier).Count -ne 1) {
            throw 'Reopening Pier did not return to the existing instance'
        }
        if (((Get-FileHash $config, $note).Hash -join ',') -ne $saved) {
            throw 'The restarted app changed settings or the previous Docker context'
        }
        if ((Get-FileHash -LiteralPath $sessions).Hash -ne $sessionHash) {
            throw 'A second launch replaced the running session'
        }
        Write-Output "Verified upgrade from $FromVersion to $version, automatic restart, single instance and retained settings"
        Assert-PierLoginDisabled 'upgrade, restart and second launch'
    } finally {
        if (!$app.HasExited) { $app.Kill($true); $app.WaitForExit() }
    }
    Uninstall-PierTestCopy
}

if ($env:GITHUB_REF -eq 'refs/heads/test/1.0.0-rc.2') {
    Test-PierRestartUpgrade '0.3.0'
    Test-PierRestartUpgrade '1.0.0-rc.1'
}
