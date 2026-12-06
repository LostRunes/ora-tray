# Measures Ora Tray's memory and CPU on Windows, including the WebView2 processes it owns.
#
#   powershell -ExecutionPolicy Bypass -File scripts\measure.ps1 -Label "idle, panel closed"
#
# Ora must already be running. Every -Interval seconds for -Seconds seconds it sums, over
# ora-tray.exe and all of its descendants (msedgewebview2.exe browser, GPU, renderer...):
#   * working set (RAM currently in use, includes shared pages)
#   * private bytes (memory only this app uses; the fairer number)
#   * CPU % of the whole machine (from TotalProcessorTime deltas, all cores = 100%)
# and prints min / median / max. Raw samples go to measurements\<label>.csv.
# Syncthing is NOT counted even when Ora started it (it is a separate program that carries the relay
# folder); its own memory is printed on a separate line at the end.

param(
  [string]$Label = "idle",
  [int]$Seconds = 120,
  [int]$Interval = 5,
  [string]$ProcessName = "ora-tray"
)

$ErrorActionPreference = "Stop"
$root = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $root) { throw "$ProcessName.exe is not running. Start Ora first." }

function Get-Tree([int]$rootId) {
  $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
  $ids = New-Object System.Collections.Generic.List[int]
  $ids.Add($rootId)
  $added = $true
  while ($added) {
    $added = $false
    foreach ($p in $all) {
      if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId) -and $p.Name -notlike "syncthing*") {
        $ids.Add([int]$p.ProcessId); $added = $true
      }
    }
  }
  return $ids
}

function Get-Totals([System.Collections.Generic.List[int]]$ids) {
  $ws = 0L; $priv = 0L; $cpu = 0.0; $n = 0
  foreach ($id in $ids) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p) { $ws += $p.WorkingSet64; $priv += $p.PrivateMemorySize64; $cpu += $p.TotalProcessorTime.TotalSeconds; $n++ }
  }
  return [pscustomobject]@{ ws = $ws; priv = $priv; cpu = $cpu; n = $n }
}

$cores = [Environment]::ProcessorCount
$samples = @()
$ids = Get-Tree $root.Id
$prev = Get-Totals $ids
$prevT = Get-Date
Write-Host "Measuring '$Label' for $Seconds s ($($ids.Count) processes: ora-tray + WebView2), $cores logical cores..."
for ($t = 0; $t -lt $Seconds; $t += $Interval) {
  Start-Sleep -Seconds $Interval
  $ids = Get-Tree $root.Id   # webviews may start or stop
  $cur = Get-Totals $ids
  $now = Get-Date
  $dt = ($now - $prevT).TotalSeconds
  $cpuPct = [math]::Max(0, ($cur.cpu - $prev.cpu)) / ($dt * $cores) * 100
  $samples += [pscustomobject]@{
    time = $now.ToString("HH:mm:ss"); processes = $cur.n
    workingSetMB = [math]::Round($cur.ws / 1MB, 1); privateMB = [math]::Round($cur.priv / 1MB, 1); cpuPct = [math]::Round($cpuPct, 3)
  }
  $prev = $cur; $prevT = $now
}

function Stat($xs) {
  $s = $xs | Sort-Object
  $mid = $s[[int][math]::Floor(($s.Count - 1) / 2)]
  return "min {0}  median {1}  max {2}" -f $s[0], $mid, $s[-1]
}

New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot "..\measurements") | Out-Null
$safe = ($Label -replace '[^\w-]+', '_')
$csv = Join-Path $PSScriptRoot "..\measurements\$safe.csv"
$samples | Export-Csv -NoTypeInformation -Path $csv

Write-Host ""
Write-Host "== $Label ($($samples.Count) samples, every $Interval s)"
Write-Host ("Working set MB : " + (Stat ($samples | ForEach-Object workingSetMB)))
Write-Host ("Private MB     : " + (Stat ($samples | ForEach-Object privateMB)))
Write-Host ("CPU % (machine): " + (Stat ($samples | ForEach-Object cpuPct)))
Write-Host ("Processes      : " + (Stat ($samples | ForEach-Object processes)))
Write-Host "Samples: $csv"
$st = Get-Process -Name syncthing -ErrorAction SilentlyContinue
if ($st) {
  $stMB = [math]::Round((($st | Measure-Object PrivateMemorySize64 -Sum).Sum) / 1MB, 1)
  Write-Host "Not counted above: Syncthing ($($st.Count) processes) uses $stMB MB private memory of its own."
}
