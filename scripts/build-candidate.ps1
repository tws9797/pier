# Build the same NSIS target as a release, without accessing the updater key.
# The explicit target keeps test output separate from scripts/release.ps1.
#Requires -Version 7
$ErrorActionPreference = 'Stop'
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $version = (Get-Content -Raw src-tauri/tauri.conf.json | ConvertFrom-Json).version
    $package = Get-Content -Raw package.json | ConvertFrom-Json
    $metadata = cargo metadata --manifest-path src-tauri/Cargo.toml --locked --no-deps --format-version 1
    if ($LASTEXITCODE) { throw 'Could not read Cargo metadata' }
    $metadata = $metadata | ConvertFrom-Json
    $crate = $metadata.packages | Where-Object name -eq pier
    if (!$version -or $version -cne $package.version -or $version -cne $crate.version) {
        throw 'Version mismatch between tauri.conf.json, package.json and Cargo.toml'
    }
    if ($env:GITHUB_REF_TYPE -eq 'tag' -and $env:GITHUB_REF_NAME -cne "v$version") {
        throw "Expected tag v$version, got $env:GITHUB_REF_NAME"
    }

    $target = 'x86_64-pc-windows-msvc'
    npm run tauri -- build --ci --no-sign --target $target --bundles nsis --config src-tauri/tauri.ci.conf.json -- --locked
    if ($LASTEXITCODE) { throw "Tauri build failed ($LASTEXITCODE)" }

    $name = "Pier_${version}_x64-setup.exe"
    $buildRoot = $metadata.target_directory
    $release = Join-Path $buildRoot "$target/release"
    $exe = Join-Path $release "bundle/nsis/$name"
    if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Get-Item -LiteralPath $exe).Length) {
        throw "Missing or empty installer at $exe"
    }
    if ((Get-FileHash "$release/LICENSE.txt").Hash -ne (Get-FileHash LICENSE).Hash) {
        throw 'The bundled license differs from LICENSE'
    }
    $out = Join-Path $PWD 'src-tauri/target/candidate'
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    Copy-Item -LiteralPath $exe, 'LICENSE' -Destination $out
    $hash = (Get-FileHash -LiteralPath "$out/$name" -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $name" | Set-Content -Encoding utf8NoBOM "$out/SHA256SUMS"
    Write-Output "Unsigned installer at $out/$name ($hash)"
} finally {
    Pop-Location
}
