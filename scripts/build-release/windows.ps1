# Runs on the Windows computer, from a fresh checkout; see ../build-release.py.
param([Parameter(Mandatory)][string]$Tag, [Parameter(Mandatory)][string]$Commit)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = Split-Path (Split-Path $PSScriptRoot)
$base = Split-Path $source
function Invoke-Checked { $program, $rest = $args; & $program @rest; if ($LASTEXITCODE) { throw "$program failed" } }

# Python runs the build scripts. Windows has none, so use a pinned one from here.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$archive = "$base\python.zip"
Invoke-WebRequest -UseBasicParsing 'https://www.python.org/ftp/python/3.14.11/python-3.14.11-embeddable-amd64.zip' -OutFile $archive
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne '516a66eb4ac3e0ae7d3ec16ae637f7857b4e7e50bfd7655a66a3c483cfbc8c47') { throw 'Unexpected Python archive' }
Expand-Archive $archive "$base\python"
$python = "$base\python\python.exe"

# The installed Microsoft compiler.
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'Installed Visual Studio C++ build tools are required' }
$variables = cmd /s /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul && set"
if ($LASTEXITCODE) { throw 'The Microsoft compiler could not be set up' }
$variables | Where-Object { $_ -match '^(PATH|INCLUDE|LIB|LIBPATH|VCToolsInstallDir|WindowsSdkDir)=' } |
  ForEach-Object { $name, $value = $_ -split '=', 2; Set-Item "env:$name" $value }

# Everything the build writes stays next to the checkout and goes away with it.
$env:CARGO_HOME = "$base\cargo"
$env:CARGO_TARGET_DIR = "$base\target"
$env:TEMP = $env:TMP = (New-Item -ItemType Directory "$base\tmp").FullName
$env:PYTHONDONTWRITEBYTECODE = '1'
$bash = Join-Path (Split-Path (Split-Path (Get-Command git).Source)) 'bin\bash.exe'
Set-Location $source
Invoke-Checked $python scripts/release-build-inputs.py --install --local --work "$base\rust" --target x86_64-pc-windows-msvc --bash $bash
Invoke-Checked $python scripts/alpha-release.py build-cli --tag $Tag --commit $Commit --platform cli-windows-x64 --inputs "$base\rust\receipt.json" --output "$base\out"
Copy-Item "$base\rust\receipt.json" "$base\out\inputs-windows.json"
