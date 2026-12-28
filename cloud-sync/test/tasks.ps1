# Tests cloud-tasks.ps1 with pretend tasks. Run: pwsh test/tasks.ps1
$script = Join-Path $PSScriptRoot "../cloud-tasks.ps1"
$global:bad = 0; $global:refuse = $false
function Reset { $global:states = [ordered]@{ "QBT minute" = "Ready"; "QBT jobs" = "Running"; "CC minute" = "Ready"; "CC nightly" = "Ready"; "OneStep" = "Ready"; "QBO Supabase Sync" = "Disabled"; "QBO nightly" = "Disabled"; "Recheck" = "Ready"; "QBT nightly" = "Ready"; "Packets" = "Ready"; "VIS off" = "Ready"; "VIS vans" = "Ready"; "VIS DTC pull" = "Ready"; "VIS DTC cycle" = "Running" }
    $global:args_ = @{ "QBT minute" = "scripts\sync_incremental.py --live"; "QBT jobs" = "scripts\sync_jobcodes.py --live"; "CC minute" = "scripts\cc_sync.py --confirm"; "CC nightly" = "scripts\cc_reconcile.py --confirm"
        "OneStep" = "scripts\onestep_sync.py --live"; "QBO Supabase Sync" = "scripts\qbo_sync.py"; "QBO nightly" = "scripts\qbo_reconcile.py"; "Recheck" = "scripts\onestep_recheck.py"; "QBT nightly" = "scripts\reconcile.py --live"
        "Packets" = "scripts\freeze_packets.py"; "VIS off" = "scripts\vis_timeoff_sync.py"; "VIS vans" = "scripts\vis_onestep_pull.py"; "VIS DTC pull" = "server\dtc_pull.py --live"; "VIS DTC cycle" = "server\dtc_cycle.py --live" } }
function global:Get-ScheduledTask { param($TaskName, $TaskPath) foreach ($n in $global:states.Keys) { if (-not $TaskName -or $TaskName -eq $n) {
    [pscustomobject]@{ TaskName = $n; TaskPath = "\"; State = $global:states[$n]; Actions = @([pscustomobject]@{ Execute = "python.exe"; Arguments = $global:args_[$n]; WorkingDirectory = "C:\x" }) } } } }
function global:Disable-ScheduledTask { param($TaskName, $TaskPath) if ($global:refuse) { throw "Access is denied." }; $global:states[$TaskName] = "Disabled" }
function global:Enable-ScheduledTask { param($TaskName, $TaskPath) $global:states[$TaskName] = "Ready" }
function Run($step, $group = "minute") { (& $script $step $group *>&1 | Out-String) }
function Now { ($global:states.Values) -join " " }
function Check($name, $ok, $extra) { if ($ok) { "ok   $name" } else { $global:bad++; "FAIL $name $extra" } }
Reset; $o = Run "off"; Check "off disables exactly the three" ($o -match "RESULT: OK" -and (Now) -eq "Disabled Disabled Disabled Ready Ready Disabled Disabled Ready Ready Ready Ready Ready Ready Running") "$o $(Now)"
$o = Run "off"; Check "safe to repeat" ($o -match "RESULT: OK") $o
$o = Run "on"; Check "on enables exactly the three" ($o -match "RESULT: OK" -and (Now) -eq "Ready Ready Ready Ready Ready Disabled Disabled Ready Ready Ready Ready Ready Ready Running") "$o $(Now)"
Reset; $o = Run "off" "overnight"; Check "off overnight disables exactly the seven" ($o -match "RESULT: OK. These 7" -and (Now) -eq "Ready Running Ready Disabled Disabled Disabled Disabled Disabled Disabled Disabled Disabled Disabled Ready Running") "$o $(Now)"
Reset; $o = Run "off" "dtools"; Check "off dtools disables exactly the two" ($o -match "RESULT: OK. These 2" -and (Now) -eq "Ready Running Ready Ready Ready Disabled Disabled Ready Ready Ready Ready Ready Disabled Disabled") "$o $(Now)"
Reset; $global:args_["OneStep"] = "scripts\cc_sync.py"; $before = Now; $o = Run "off"; Check "two tasks for one script: nothing changes" ($o -match "STOPPED: expected one" -and (Now) -eq $before) $o
Reset; $global:args_["CC minute"] = "scripts\cc_sync.py; scripts\cc_reconcile.py"; $before = Now; $o = Run "off"; Check "a task that runs more: nothing changes" ($o -match "STOPPED: .*also runs cc_reconcile.py" -and (Now) -eq $before) $o
Reset; $global:refuse = $true; $o = Run "off"; Check "a refusal is reported" ($o -match "STOPPED: Windows wouldn't change") $o
if ($global:bad) { "$($global:bad) FAILED"; exit 1 } else { "ALL PASSED" }
