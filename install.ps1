param(
  [string]$Target = "auto",
  [switch]$DryRun,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Resolve-NodeBinary {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA "Programs\Antigravity\resources\app\bin\agy-node.exe"),
    (Join-Path $env:ProgramFiles "nodejs\node.exe")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  return $null
}

$NodeBin = Resolve-NodeBinary
if (-not $NodeBin) {
  Write-Error "Node.js 22+ is required. Install from https://nodejs.org"
  exit 1
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$InstallJs = Join-Path $ScriptDir "install.js"

if (-not (Test-Path $InstallJs)) {
  $CloneDir = Join-Path $HOME ".trim-mcp-src"
  if (Test-Path (Join-Path $CloneDir ".git")) {
    git -C $CloneDir pull --ff-only
  } else {
    git clone https://github.com/jihun18/trim-mcp.git $CloneDir
  }
  $InstallJs = Join-Path $CloneDir "install.js"
}

$ArgsList = @($InstallJs, "--target", $Target)
if ($DryRun) { $ArgsList += "--dry-run" }
if ($Uninstall) { $ArgsList += "--uninstall" }

& $NodeBin @ArgsList
exit $LASTEXITCODE
