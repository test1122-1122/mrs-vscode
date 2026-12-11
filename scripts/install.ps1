[CmdletBinding()]
param(
    [string]$CodeCommand = 'code.cmd',
    [string]$UserDataDirectory,
    [string]$ExtensionsDirectory
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$options = @()
if ($UserDataDirectory) { $options += @('--user-data-dir', $UserDataDirectory) }
if ($ExtensionsDirectory) { $options += @('--extensions-dir', $ExtensionsDirectory) }
foreach ($module in @('project', 'build', 'probe', 'tools')) {
    $metadata = Get-Content -Raw -LiteralPath "$root\extensions\$module\package.json" | ConvertFrom-Json
    $vsix = Join-Path $root "dist\$($metadata.name)-$($metadata.version).vsix"
    if (!(Test-Path -LiteralPath $vsix -PathType Leaf)) { throw "Missing package: $vsix" }
    & $CodeCommand @options --install-extension $vsix --force
    if ($LASTEXITCODE -ne 0) { throw "Installing $($metadata.displayName) failed ($LASTEXITCODE)" }
}
