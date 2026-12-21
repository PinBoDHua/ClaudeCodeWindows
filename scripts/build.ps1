param(
    [switch]$SkipChecks
)

# Build Claude Code Studio (release) and copy the executable into dist\.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (!$SkipChecks) {
    $checkScript = Join-Path $PSScriptRoot 'check.ps1'
    Write-Host '==> release checks' -ForegroundColor DarkYellow
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $checkScript
    if ($LASTEXITCODE -ne 0) { throw "Release checks failed ($LASTEXITCODE)" }
}

$manifest = Get-Content (Join-Path $root 'Cargo.toml') -Raw
if ($manifest -notmatch '(?m)^version\s*=\s*"([^"]+)"') {
    throw 'Could not read package version from Cargo.toml'
}
$expectedVersion = $Matches[1]
$icon = Join-Path $root 'assets\claude-code-studio.ico'
if (!(Test-Path -LiteralPath $icon -PathType Leaf)) {
    throw "Missing application icon: $icon"
}
Write-Host '==> cargo build --release' -ForegroundColor DarkYellow
cargo build --release
if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }
New-Item -ItemType Directory -Force -Path (Join-Path $root 'dist') | Out-Null
$sourceExe = Join-Path $root 'target\release\claude-code-studio.exe'
$distExe = Join-Path $root 'dist\ClaudeCodeStudio.exe'
if (!(Test-Path -LiteralPath $sourceExe -PathType Leaf)) {
    throw "Release executable was not produced: $sourceExe"
}
Copy-Item -Force $sourceExe $distExe
$file = Get-Item -LiteralPath $distExe
$version = $file.VersionInfo
if ($version.FileVersion -notlike "$expectedVersion*") {
    throw "Unexpected executable version: $($version.FileVersion)"
}
if ($version.ProductName -ne 'Claude Code Studio') {
    throw "Executable metadata is missing the product name"
}
$size = [math]::Round($file.Length / 1MB, 1)
Write-Host "==> dist\ClaudeCodeStudio.exe v$($version.FileVersion) ($size MB) is ready." -ForegroundColor Green
