# Turns off the server tasks that Supabase is about to take over. Run on the office server, in PowerShell opened with
# "Run as administrator".
#
#   cloud-tasks.ps1 off    disables three tasks: the QuickBooks Time minute sync, its job list sync, and the CompanyCam minute sync
#   cloud-tasks.ps1 off overnight    disables seven tasks: the OneStep minute sync and the six overnight jobs
#   cloud-tasks.ps1 off dtools       disables two tasks: VIS DTC pull and VIS DTC cycle
#   cloud-tasks.ps1 on [group]       enables the same ones again. Only after Claude says the cloud copies have stopped
#
# It touches no other task and deletes nothing. Safe to repeat.
param([Parameter(Mandatory = $true, Position = 0)] [ValidateSet("off", "on")] [string]$Step,
    [Parameter(Position = 1)] [ValidateSet("minute", "overnight", "dtools")] [string]$Group = "minute")
$ErrorActionPreference = "Stop"
function Stop-Here($why) { Write-Host "STOPPED: $why" -ForegroundColor Red; exit 1 }

# Tasks whose command, or the .bat/.ps1 file it starts, mentions the script
function Find-SyncTask($script) {
    foreach ($task in Get-ScheduledTask) {
        foreach ($a in $task.Actions) {
            $text = "$($a.Execute) $($a.Arguments)"
            foreach ($m in [regex]::Matches($text, '[^"]+?\.(bat|cmd|ps1)\b')) {
                $file = $m.Value.Trim()
                if (-not (Test-Path -LiteralPath $file) -and $a.WorkingDirectory) { $file = Join-Path $a.WorkingDirectory $file }
                if (Test-Path -LiteralPath $file) { $text += "`n" + [IO.File]::ReadAllText($file) }
            }
            if ($text -match ('(?<!\w)' + [regex]::Escape($script))) {
                [pscustomobject]@{ Name = $task.TaskName; Path = $task.TaskPath; State = "$($task.State)"; Text = $text; Folder = "$($a.WorkingDirectory)".Trim('"') }
            }
        }
    }
}

$scripts = if ($Group -eq "minute") { "sync_incremental.py", "sync_jobcodes.py", "cc_sync.py" }
    elseif ($Group -eq "dtools") { "dtc_pull.py", "dtc_cycle.py" }
    else { "onestep_sync.py", "onestep_recheck.py", "reconcile.py", "freeze_packets.py", "cc_reconcile.py", "vis_timeoff_sync.py", "vis_onestep_pull.py" }
$found = @(foreach ($script in $scripts) {
    $t = @(Find-SyncTask $script)
    if ($t.Count -ne 1) { Stop-Here "expected one task that runs $script and found $($t.Count). Nothing was changed. Check that PowerShell was opened with 'Run as administrator', and send Claude this line." }
    $others = @([regex]::Matches($t[0].Text, '\w+\.py\b') | ForEach-Object { $_.Value } | Where-Object { $_ -ne $script } | Select-Object -Unique)
    if ($others) { Stop-Here "the task '$($t[0].Name)' also runs $($others -join ', '). Nothing was changed. Send Claude this line." }
    $t[0]
})
foreach ($t in $found) {
    try { if ($Step -eq "off") { [void](Disable-ScheduledTask -TaskName $t.Name -TaskPath $t.Path) } else { [void](Enable-ScheduledTask -TaskName $t.Name -TaskPath $t.Path) } }
    catch { Stop-Here "Windows wouldn't change '$($t.Name)' ($($_.Exception.Message)). Send Claude this line." }
}
foreach ($t in $found) {
    $state = "$((Get-ScheduledTask -TaskName $t.Name -TaskPath $t.Path).State)"
    if (($state -eq "Disabled") -ne ($Step -eq "off")) { Stop-Here "'$($t.Name)' is still $state. Send Claude this line." }
    Write-Host "$($t.Name): $state"
}
if ($Step -eq "off") { Write-Host "RESULT: OK. These $($found.Count) tasks are off. Leave every other task as it is." -ForegroundColor Green }
else { Write-Host "RESULT: OK. These $($found.Count) tasks are on again." -ForegroundColor Green }
