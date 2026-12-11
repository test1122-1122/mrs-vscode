[CmdletBinding()]
param([string]$OutputDirectory = (Join-Path $PSScriptRoot '..\dist'))

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dest = [System.IO.Directory]::CreateDirectory($OutputDirectory).FullName
foreach ($module in @('project', 'build', 'probe', 'tools')) {
    $source = Join-Path $root "extensions\$module"
    $metadata = Get-Content -Raw -LiteralPath (Join-Path $source 'package.json') | ConvertFrom-Json
    $file = Join-Path $dest "$($metadata.name)-$($metadata.version).vsix"
    Push-Location -LiteralPath $source
    try {
        & npm.cmd exec --yes --prefer-offline --package=@vscode/vsce@3.9.2 -- vsce package --no-dependencies --allow-missing-repository --skip-license --out $file
        if ($LASTEXITCODE -ne 0) { throw "Packaging $module failed ($LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}
