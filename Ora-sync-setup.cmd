<# :
@echo off
rem Sets up Syncthing as Ora's relay folder (C:\OraRelay), laptop to laptop, no cloud storage.
rem   Ora-sync-setup.cmd                      first laptop: install, create the folder, show this laptop's ID
rem   Ora-sync-setup.cmd <OTHER-DEVICE-ID>    also connect to the other laptop and share the folder with it
rem Run it on both laptops, each time with the OTHER laptop's ID. Safe to run again.
powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((Get-Content -Raw -LiteralPath '%~f0'))) %*"
echo.
pause
exit /b
#>
param([string]$OtherDeviceId = "", [string]$OtherName = "Other Ora laptop")

# Native tools write progress to stderr; PowerShell 5 must not treat that as a failure.
$ErrorActionPreference = "Continue"
$Folder = "C:\OraRelay"
$FolderId = "ora-relay"

function Step($t) { Write-Host ""; Write-Host "== $t" -ForegroundColor Cyan }

# ---------------------------------------------------------------- 1. Syncthing installed
Step "Syncthing"
$exe = (Get-Command syncthing -ErrorAction SilentlyContinue).Source
if (-not $exe) { $exe = "$env:LOCALAPPDATA\Microsoft\WinGet\Links\syncthing.exe" }
if (-not (Test-Path $exe)) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw "winget is missing. Install Syncthing from https://syncthing.net/downloads/ and run this again."
  }
  Write-Host "Installing Syncthing (free, open source) with winget..."
  winget install --id Syncthing.Syncthing -e --silent --accept-source-agreements --accept-package-agreements | Out-Host
  $exe = "$env:LOCALAPPDATA\Microsoft\WinGet\Links\syncthing.exe"
  if (-not (Test-Path $exe)) { throw "Syncthing did not install. Install it from https://syncthing.net/downloads/ and run this again." }
}
Write-Host (& $exe --version)

# ---------------------------------------------------------------- 2. running now and at every sign-in
$env:STNODEFAULTFOLDER = "1"   # don't create the default "Sync" folder
if (-not (Get-Process syncthing -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath $exe -ArgumentList "serve", "--no-browser" -WindowStyle Hidden
  Write-Host "Started Syncthing in the background."
} else {
  Write-Host "Syncthing is already running."
}
$startup = [Environment]::GetFolderPath("Startup")
$lnk = Join-Path $startup "Syncthing (Ora relay).lnk"
if (-not (Test-Path $lnk)) {
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $s.TargetPath = $exe
  $s.Arguments = "serve --no-browser"
  $s.WindowStyle = 7
  $s.Save()
  Write-Host "Syncthing will start when you sign in to Windows."
}

# wait until it answers
$ok = $false
for ($i = 0; $i -lt 60; $i++) {
  $null = cmd /c "`"$exe`" cli show system >nul 2>&1"
  if ($LASTEXITCODE -eq 0) { $ok = $true; break }
  Start-Sleep -Milliseconds 500
}
if (-not $ok) { throw "Syncthing did not start. Open http://127.0.0.1:8384 to check." }

# ---------------------------------------------------------------- 3. the relay folder
Step "Relay folder $Folder"
New-Item -ItemType Directory -Force -Path $Folder | Out-Null
$folders = (& $exe cli config folders list) -split "`r?`n"
if ($folders -notcontains $FolderId) {
  & $exe cli config folders add --id $FolderId --label "Ora relay" --path $Folder
  if ($LASTEXITCODE -ne 0) { throw "Could not create the shared folder." }
  Write-Host "Shared folder '$FolderId' created."
} else {
  Write-Host "Shared folder '$FolderId' already set up."
}

# ---------------------------------------------------------------- 4. the other laptop
if ($OtherDeviceId) {
  Step "Connecting to the other laptop"
  $OtherDeviceId = $OtherDeviceId.Trim().ToUpper()
  $devices = (& $exe cli config devices list) -split "`r?`n"
  if ($devices -notcontains $OtherDeviceId) {
    & $exe cli config devices add --device-id $OtherDeviceId --name $OtherName
    if ($LASTEXITCODE -ne 0) { throw "That doesn't look like a Syncthing device ID (it looks like XXXXXXX-XXXXXXX-... , 8 groups)." }
    Write-Host "Added $OtherName."
  }
  $shared = (& $exe cli config folders $FolderId devices list) -split "`r?`n"
  if ($shared -notcontains $OtherDeviceId) {
    & $exe cli config folders $FolderId devices add --device-id $OtherDeviceId
    if ($LASTEXITCODE -ne 0) { throw "Could not share the folder with the other laptop." }
    Write-Host "Shared $Folder with it."
  }
}

# ---------------------------------------------------------------- 5. what to do next
$me = (& $exe device-id).Trim()
Set-Clipboard -Value $me
Step "Done"
Write-Host "This laptop's Syncthing ID (copied to the clipboard):"
Write-Host ""
Write-Host "   $me" -ForegroundColor Yellow
Write-Host ""
if ($OtherDeviceId) {
  Write-Host "If the other laptop has not added this one yet, run this script there with the ID above."
} else {
  Write-Host "On the other laptop run:   Ora-sync-setup.cmd $me"
  Write-Host "Then run it here again with the ID that laptop shows."
}
Write-Host ""
Write-Host "In Ora on both laptops: Settings > relay folder > $Folder, then pair them (Show a code / Enter a code)."
Write-Host "Syncthing's own page, to see the connection: http://127.0.0.1:8384"
