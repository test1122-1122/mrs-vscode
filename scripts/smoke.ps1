[CmdletBinding()]
param(
    [string]$InstallPath = 'C:\MounRiver\MounRiver_Studio3',
    [string]$CodeCommand = 'code.cmd'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('mrs-host-' + [Guid]::NewGuid().ToString('N'))
$project = Join-Path $temp 'CH32V003'
$profile = Join-Path $temp 'profile'
$extensions = Join-Path $temp 'extensions'
$harness = Join-Path $temp 'harness'
$null = New-Item -ItemType Directory -Path $project, $harness, "$profile\User"
$archive = Join-Path $InstallPath 'resources\app\resources\win32\components\WCH\SDK\default\RISC-V\CH32V003\NoneOS\CH32V003F4P.zip'
Expand-Archive -LiteralPath $archive -DestinationPath $project
@{name='mrs-smoke'; publisher='local'; version='0.0.1'; engines=@{vscode='^1.85.0'}} | ConvertTo-Json | Set-Content -LiteralPath "$harness\package.json" -Encoding utf8
@{'mrs.installPath'=$InstallPath; 'security.workspace.trust.enabled'=$false; 'extensions.autoUpdate'=$false; 'workbench.startupEditor'='none'} | ConvertTo-Json | Set-Content -LiteralPath "$profile\User\settings.json" -Encoding utf8
& "$PSScriptRoot\install.ps1" -CodeCommand $CodeCommand -UserDataDirectory $profile -ExtensionsDirectory $extensions

$env:MRS_SMOKE_LOG = Join-Path $temp 'result.log'
Write-Output "Testing in $temp"
& $CodeCommand --user-data-dir $profile --extensions-dir $extensions --new-window --disable-workspace-trust --skip-welcome --skip-release-notes "--extensionDevelopmentPath=$harness" "--extensionTestsPath=$PSScriptRoot\extension-host-smoke.js" $project
$status = $LASTEXITCODE
$deadline = [DateTime]::UtcNow.AddMinutes(2)
while ($status -eq 0 -and [DateTime]::UtcNow -lt $deadline) {
    if ((Test-Path $env:MRS_SMOKE_LOG) -and (Select-String -LiteralPath $env:MRS_SMOKE_LOG -Pattern '^(PASS|FAIL)$' -Quiet)) { break }
    Start-Sleep -Milliseconds 350
}
if (Test-Path $env:MRS_SMOKE_LOG) { Get-Content -LiteralPath $env:MRS_SMOKE_LOG }
if ($status -ne 0 -or !(Test-Path $env:MRS_SMOKE_LOG) -or (Get-Content -LiteralPath $env:MRS_SMOKE_LOG -Tail 1) -ne 'PASS') {
    throw "Extension host smoke test failed. Logs: $temp"
}
