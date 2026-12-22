# Gem Windows Installer (MIT) — https://github.com/iolmoapp/gem
$ErrorActionPreference = "Stop"

$Repo = if ($env:GEM_REPO) { $env:GEM_REPO } else { "iolmoapp/gem" }
$Ref = if ($env:GEM_REF) { $env:GEM_REF } else { "main" }
$InstallDir = if ($env:GEM_INSTALL_DIR) { $env:GEM_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "gem" }
$BinDir = if ($env:GEM_BIN_DIR) { $env:GEM_BIN_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("gem-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

try {
  $ZipPath = Join-Path $TmpDir "gem.zip"
  $ZipUrl = "https://codeload.github.com/$Repo/zip/refs/heads/$Ref"
  Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing
  Expand-Archive -Path $ZipPath -DestinationPath $TmpDir -Force

  $SrcDir = Get-ChildItem -Path $TmpDir -Directory | Select-Object -First 1
  if (-not $SrcDir -or -not (Test-Path (Join-Path $SrcDir.FullName "bin\gem.mjs"))) {
    throw "Downloaded archive did not contain bin\gem.mjs"
  }

  foreach ($sub in @("src", "bin")) {
    $dst = Join-Path $InstallDir $sub
    if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
    Copy-Item -Recurse -Force (Join-Path $SrcDir.FullName $sub) $dst
  }
  Copy-Item -Force (Join-Path $SrcDir.FullName "package.json") (Join-Path $InstallDir "package.json")
  Copy-Item -Force (Join-Path $SrcDir.FullName "LICENSE") (Join-Path $InstallDir "LICENSE")

  $EntryJs = Join-Path $InstallDir "bin\gem.mjs"
  $CmdPath = Join-Path $BinDir "gem.cmd"
  $NodeFallback = if ($env:GEM_NODE_FALLBACK) { $env:GEM_NODE_FALLBACK } else { "" }
  $Wrapper = @(
    "@echo off"
    "rem antigravitly-gem-cli (https://github.com/$Repo)"
    "where node >nul 2>nul && (node `"$EntryJs`" %* & exit /b %errorlevel%)"
    if ($NodeFallback) { "set ELECTRON_RUN_AS_NODE=1`r`n`"$NodeFallback`" `"$EntryJs`" %*" } else { "echo gem requires Node.js >=22.5 on PATH. 1>&2 & exit /b 1" }
  ) -join "`r`n"
  Set-Content -Path $CmdPath -Value ($Wrapper + "`r`n") -Encoding ASCII
  Write-Host "Installed gem to $CmdPath ($InstallDir)"
} finally {
  Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
}
