# One-command installer for Podlet on Windows (PowerShell 5.1+).
#
#   irm https://raw.githubusercontent.com/HellKaiser45/Podlet/main/scripts/install.ps1 | iex
#
# What it does:
#   1. installs Bun if it is missing (https://bun.sh)
#   2. gets the Podlet source into $PodletDir:
#        - with git: clones the branch, or pulls an existing checkout
#        - without git: downloads the branch zip from GitHub and extracts it
#          (extracted OVER an existing non-git $PodletDir, overwriting files)
#   3. runs `bun run setup --open-ui` — also installs `uv`/`uvx` (from astral.sh)
#      and Node.js `npm`/`npx` (user-local under %LOCALAPPDATA%\node, no Admin)
#      so the CLI tools MCP servers spawn are on PATH; then JS deps, Python
#      agent core venv (Python is fetched automatically via uv when missing),
#      ~/.podlet seed, `podlet` on PATH, web UI build — then opens the UI in
#      your browser
#
# Parameters (only when run as a saved script, e.g. .\install.ps1 -Branch main):
#   -PodletDir  where to install the source (default: $HOME\Podlet)
#   -Branch     branch to install           (default: main)
#   -Repo       GitHub repo as owner/name   (default: HellKaiser45/Podlet)

param(
  [string]$PodletDir = "$HOME\Podlet",
  [string]$Branch = "main",
  [string]$Repo = "HellKaiser45/Podlet"
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 defaults to TLS 1.0/1.1; GitHub and bun.sh need TLS 1.2.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Say($message) { Write-Host "[podlet] $message" -ForegroundColor Cyan }
function Die($message) { Write-Host "error: $message" -ForegroundColor Red; exit 1 }
function Test-Command($name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

# ── Bun ──────────────────────────────────────────────────────────────
if (-not (Test-Command "bun")) {
  Say "Bun not found - installing it from https://bun.sh ..."
  irm bun.sh/install.ps1 | iex
  $bunBin = Join-Path $env:USERPROFILE ".bun\bin"
  if (-not (Test-Path $bunBin) -and $env:BUN_INSTALL) {
    $bunBin = Join-Path $env:BUN_INSTALL "bin"
  }
  if (Test-Path $bunBin) {
    $env:Path = "$bunBin;$env:Path"
  }
  if (-not (Test-Command "bun")) {
    Die "Bun install finished but 'bun' is still not on PATH. Open a new terminal and re-run."
  }
}

# ── Source: git if available, otherwise the branch zip ───────────────
if (Test-Command "git") {
  if (Test-Path (Join-Path $PodletDir ".git")) {
    Say "Updating existing checkout at $PodletDir ..."
    git -C $PodletDir pull --ff-only
    if ($LASTEXITCODE -ne 0) { Die "git pull failed (exit code $LASTEXITCODE)." }
  } elseif (Test-Path $PodletDir) {
    Die "$PodletDir exists and is not a git checkout. Use -PodletDir to pick another path."
  } else {
    Say "Cloning Podlet ($Branch) into $PodletDir ..."
    git clone --branch $Branch "https://github.com/$Repo.git" $PodletDir
    if ($LASTEXITCODE -ne 0) { Die "git clone failed (exit code $LASTEXITCODE)." }
  }
} else {
  Say "git not found - downloading the source zip ($Branch) instead ..."
  $zipUrl = "https://github.com/$Repo/archive/refs/heads/$Branch.zip"
  $repoName = $Repo.Split('/')[-1]
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("podlet-install-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  try {
    $zip = Join-Path $tmp "podlet.zip"
    Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $src = Join-Path $tmp "$repoName-$Branch"
    if (-not (Test-Path $src)) { Die "Could not find the extracted source folder at $src." }
    if (Test-Path $PodletDir) {
      if (Test-Path (Join-Path $PodletDir ".git")) {
        Die "$PodletDir is a git checkout but git is not installed. Install git to update it."
      }
      Say "$PodletDir exists without .git - extracting over it (existing files overwritten) ..."
      Get-ChildItem -Path $src -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $PodletDir -Recurse -Force
      }
    } else {
      $parent = Split-Path -Parent $PodletDir
      if ($parent -and -not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      Move-Item -Path $src -Destination $PodletDir
    }
  } finally {
    Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# ── Setup (+ open the UI when done) ──────────────────────────────────
Set-Location $PodletDir
Say "Running setup ..."
& bun run setup --open-ui
if ($LASTEXITCODE -ne 0) { Die "setup failed (exit code $LASTEXITCODE)." }
