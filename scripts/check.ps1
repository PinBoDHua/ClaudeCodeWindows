# Run the local release-quality checks for Claude Code Studio.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Invoke-CheckedCommand {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][scriptblock]$Command
    )
    Write-Host "==> $Name" -ForegroundColor DarkYellow
    & $Command
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed ($LASTEXITCODE)"
    }
}

Invoke-CheckedCommand 'cargo fmt --check' { cargo fmt --all -- --check }
Invoke-CheckedCommand 'cargo test' { cargo test --all-targets }
Invoke-CheckedCommand 'cargo clippy' { cargo clippy --all-targets --all-features -- -D warnings }

Write-Host '==> JavaScript syntax checks' -ForegroundColor DarkYellow
Get-ChildItem -LiteralPath (Join-Path $root 'ui\js') -Filter '*.js' -File | ForEach-Object {
    & node --check $_.FullName
    if ($LASTEXITCODE -ne 0) {
        throw "JavaScript syntax check failed: $($_.Name)"
    }
}

Invoke-CheckedCommand 'JavaScript regression tests' {
    $tests = Get-ChildItem -LiteralPath (Join-Path $root 'tests') -Filter '*.test.js' -File
    if (!$tests) { throw 'No JavaScript regression tests found' }
    & node --test $tests.FullName
}

Write-Host 'All release checks passed.' -ForegroundColor Green
