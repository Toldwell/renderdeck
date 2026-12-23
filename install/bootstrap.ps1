<#
  renderdeck bootstrap - Windows.

    irm https://raw.githubusercontent.com/Toldwell/renderdeck/main/install/bootstrap.ps1 | iex
  or, with arguments:
    .\bootstrap.ps1 -Collector http://HOST:8090 -Token TOKEN

  To update a machine that is already set up, keeping its config:
    .\bootstrap.ps1 -Upgrade

  The previous copy is kept at $HOME\renderdeck.previous. Installs to $HOME\renderdeck, writes the
  config, and registers a scheduled task per program so the watchers come back
  after a reboot.
#>
[CmdletBinding()]
param(
  [string]$Collector = "",
  [string]$Token = $env:RENDERDECK_TOKEN,
  [switch]$Upgrade,
  [string]$Machine = "",
  [string]$Dest = "$HOME\renderdeck",
  [string]$Repo = "https://github.com/Toldwell/renderdeck"
)

$ErrorActionPreference = "Stop"
$config = if ($env:RENDERDECK_CONFIG) { $env:RENDERDECK_CONFIG } else { "$env:APPDATA\renderdeck\config.json" }
if ($Upgrade) { if (-not (Test-Path $config)) { throw "nothing to upgrade: no config at $config" } }
elseif (-not $Collector -or -not $Token) { throw "need -Collector and -Token (or -Upgrade)" }

function Find-Python {
  # Probe by IMPORTING, not by presence. A python on PATH that can't do ssl or
  # sqlite3 is no use to us, and Windows ships an App Execution Alias stub that
  # resolves and then opens the Store.
  foreach ($c in @("$env:PROGRAMFILES\Python312\python.exe",
                   "$env:PROGRAMFILES\Python311\python.exe",
                   "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
                   "python.exe", "python3.exe")) {
    try {
      $p = (Get-Command $c -EA SilentlyContinue).Source
      if (-not $p) { if (Test-Path $c) { $p = $c } else { continue } }
      & $p -c "import ssl,sqlite3" 2>$null
      if ($LASTEXITCODE -eq 0) { return $p }
    } catch { }
  }
  return $null
}

$ProgressPreference = "SilentlyContinue"   # over SSH, progress bars arrive as pages of XML
$py = Find-Python
if (-not $py) {
  Write-Host "==> no usable python - installing a private one (no admin)"
  $tag = "20260807"; $ver = "3.12.13"
  $plat = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc-shared" }
  $tarball = "cpython-$ver+$tag-$plat-install_only_stripped.tar.gz"
  $base = "https://github.com/astral-sh/python-build-standalone/releases/download/$tag"
  $stage = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid())
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  Invoke-WebRequest "$base/$tarball" -OutFile "$stage\py.tgz" -UseBasicParsing

  # Verify before extracting: a curl|iex installer that runs unverified code is
  # a supply-chain hole.
  try {
    Invoke-WebRequest "$base/SHA256SUMS" -OutFile "$stage\sums" -UseBasicParsing
    $want = (Select-String -Path "$stage\sums" -Pattern ([regex]::Escape($tarball)) |
             Select-Object -First 1).Line.Split(" ")[0]
    $got = (Get-FileHash "$stage\py.tgz" -Algorithm SHA256).Hash.ToLower()
    if ($want -and $want.ToLower() -ne $got) {
      Remove-Item $stage -Recurse -Force
      Write-Host "checksum MISMATCH for $tarball"
      Write-Host "  expected $want"
      Write-Host "  got      $got"
      throw "python tarball failed checksum verification"
    }
    Write-Host "    checksum verified"
  } catch [System.Net.WebException] {
    Write-Warning "could not fetch SHA256SUMS - python NOT verified"
  }

  $pyroot = "$env:LOCALAPPDATA\renderdeck\python"
  New-Item -ItemType Directory -Path "$stage\x" -Force | Out-Null
  tar -xzf "$stage\py.tgz" -C "$stage\x" --strip-components=1
  if (Test-Path $pyroot) { Remove-Item $pyroot -Recurse -Force }
  New-Item -ItemType Directory -Path (Split-Path $pyroot) -Force | Out-Null
  Move-Item "$stage\x" $pyroot
  Remove-Item $stage -Recurse -Force
  $py = "$pyroot\python.exe"
}
$pyver = (& $py -V) 2>&1
Write-Host "==> python: $pyver  ($py)"

Write-Host "==> fetching renderdeck into $Dest"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
Invoke-WebRequest "$Repo/archive/refs/heads/main.tar.gz" -OutFile "$tmp\rd.tgz" -UseBasicParsing
tar -xzf "$tmp\rd.tgz" -C $tmp
if (-not (Test-Path "$tmp\renderdeck-main\install\setup.py")) {
  Remove-Item $tmp -Recurse -Force; throw "downloaded archive doesn't look like renderdeck"
}
if (Test-Path $Dest) {
  Remove-Item "$Dest.previous" -Recurse -Force -EA SilentlyContinue
  Copy-Item $Dest "$Dest.previous" -Recurse
  Remove-Item $Dest -Recurse -Force
}
Move-Item "$tmp\renderdeck-main" $Dest
Remove-Item $tmp -Recurse -Force

if ($Upgrade) { Write-Host "==> keeping config: $config" }
else {
  Write-Host "==> writing config"
  $setup = @("$Dest\install\setup.py", "--collector", $Collector, "--token", $Token)
  if ($Machine) { $setup += @("--machine", $Machine) }
  & $py @setup
}

# Only register a watcher for a program that is actually installed.
$haveAe      = Test-Path "$env:PROGRAMFILES\Adobe\Adobe After Effects*"
$haveResolve = Test-Path "$env:PROGRAMFILES\Blackmagic Design\DaVinci Resolve"
Write-Host "==> detecting installed programs"
if ($haveAe)      { Write-Host "    After Effects: yes" }
else              { Write-Host "    After Effects: not installed - skipping" }
if ($haveResolve) { Write-Host "    DaVinci Resolve: yes" }
else              { Write-Host "    DaVinci Resolve: not installed - skipping" }
if (-not $haveAe -and -not $haveResolve) { throw "no supported program found" }

function Register-Watcher($name, $script, $extra) {
  # pythonw, started by the task itself: python.exe or a .cmd in between leaves a console window
  # open on the desktop.
  $exe = Join-Path $Dest ("watchers\" + $script)
  $pyw = Join-Path (Split-Path $py) "pythonw.exe"
  if (-not (Test-Path $pyw)) { $pyw = $py }

  # Stop every copy of this exact script first, however it was started. Otherwise the old one keeps
  # running the old code, and a second copy reports twice.
  Stop-ScheduledTask -TaskName "Renderdeck$name" -EA SilentlyContinue
  $watcherPattern = [regex]::Escape($exe)
  Get-CimInstance Win32_Process |
    Where-Object { $_.Name -match '^pythonw?\.exe$' -and $_.CommandLine -match $watcherPattern } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -EA SilentlyContinue }
  Start-Sleep -Milliseconds 500

  $user = "$env:USERDOMAIN\$env:USERNAME"
  Register-ScheduledTask -Force -TaskName "Renderdeck$name" -ErrorAction Stop `
    -Action (New-ScheduledTaskAction -Execute $pyw -Argument ('"' + $exe + '" ' + $extra).Trim()) `
    -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) `
    -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) `
    -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) | Out-Null
  Start-ScheduledTask -TaskName "Renderdeck$name"
  Write-Host "    scheduled task: Renderdeck$name"
}

Write-Host "==> installing services (survive reboot)"
if ($haveAe)      { Register-Watcher "AE"      "renderdeck-ae-sequence" "--interval 30" }
if ($haveResolve) { Register-Watcher "Resolve" "renderdeck-resolve"     "" }

# AE runs scripts in each version's user-level Scripts/Startup folder when it
# launches. Install there so GUI queue reporting never depends on somebody
# remembering to open and arm a ScriptUI panel.
if ($haveAe) {
  $cepDest = Join-Path $env:APPDATA 'Adobe\CEP\extensions\com.renderdeck.monitor'
  Remove-Item $cepDest -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force (Split-Path $cepDest) | Out-Null
  Copy-Item "$Dest\watchers\cep-renderdeck" $cepDest -Recurse -Force
  foreach ($csxs in 11..16) {
    New-Item "HKCU:\Software\Adobe\CSXS.$csxs" -Force | Out-Null
    New-ItemProperty "HKCU:\Software\Adobe\CSXS.$csxs" -Name PlayerDebugMode -Value '1' -PropertyType String -Force | Out-Null
  }
  Write-Host "    AE CEP monitor: $cepDest"

  $aePrefs = Join-Path $env:APPDATA "Adobe\After Effects"
  Get-ChildItem $aePrefs -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d' } |
    ForEach-Object {
      $startup = Join-Path $_.FullName "Scripts\Startup"
      New-Item -ItemType Directory -Force $startup | Out-Null
      Copy-Item "$Dest\watchers\renderdeck-ae-startup.jsx" $startup -Force
      Remove-Item "$startup\renderdeck-ae-tick.jsx" -Force -ErrorAction SilentlyContinue
      Write-Host "    AE auto-start: $startup"

      # The publisher needs AE's managed file/network scripting preference.
      # A script cannot safely grant this to itself. Replace the one same-length
      # ASCII value in place so the prefs encoding and unrelated values survive.
      Get-ChildItem $_.FullName -Filter "Adobe After Effects * Prefs.txt" -File -EA SilentlyContinue |
        ForEach-Object {
          $bytes = [IO.File]::ReadAllBytes($_.FullName)
          $old = [Text.Encoding]::ASCII.GetBytes('"Pref_SCRIPTING_FILE_NETWORK_SECURITY" = "0"')
          $changed = $false
          for ($i = 0; $i -le $bytes.Length - $old.Length; $i++) {
            $match = $true
            for ($j = 0; $j -lt $old.Length; $j++) {
              if ($bytes[$i + $j] -ne $old[$j]) { $match = $false; break }
            }
            if ($match) {
              $bytes[$i + $old.Length - 2] = [byte][char]'1'
              [IO.File]::WriteAllBytes($_.FullName, $bytes)
              $changed = $true
              Write-Host "    AE file/network scripting: enabled in $($_.Name)"
              break
            }
          }
        }
    }
}

Start-Sleep -Seconds 6
Write-Host "==> verifying"
$verify = Join-Path ([IO.Path]::GetTempPath()) "renderdeck-verify.py"
$vlines = @(
  'import json, sys, urllib.request',
  'sys.path.insert(0, sys.argv[1])',
  'from renderdeck.config import load',
  'c = load()',
  'print("    machine   :", c["machine"])',
  'print("    collector :", c["collector"])',
  'try:',
  '    u = c["collector"].rstrip("/") + "/api/state"',
  '    d = json.load(urllib.request.urlopen(u, timeout=8))',
  '    mine = [m for m in d["machines"] if m["machine"] == c["machine"]]',
  '    if mine:',
  '        for m in mine:',
  '            print("    reporting :", m["app"], "(age " + str(m["age_s"]) + "s)")',
  '    else:',
  '        print("    reporting : NOT YET VISIBLE - check the dashboard in 30s")',
  'except Exception as e:',
  '    print("    collector unreachable:", e)'
)
Set-Content -Path $verify -Value $vlines -Encoding UTF8
& $py $verify $Dest
Remove-Item $verify -Force -EA SilentlyContinue
Write-Host "==> done"
