param(
  [string]$Target = "auto",
  [switch]$DryRun
)

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $ScriptDir "install.ps1") -Target $Target -DryRun:$DryRun -Uninstall
exit $LASTEXITCODE
