# Tests cloud-tasks.ps1 with pretend tasks. Run: pwsh test/tasks.ps1
$script = Join-Path $PSScriptRoot "../cloud-tasks.ps1"
$global:bad = 0; $global:refuse = $false
function Reset { $global:states = [ordered]@{ "QBT minute" = "Ready"; "QBT jobs" = "Running"; "CC minute" = "Ready"; "CC nightly" = "Ready"; "OneStep" = "Ready"; "QBO Supabase Sync" = "Disabled" }
    $global:args_ = @{ "QBT minute" = "scripts\sync_incremental.py --live"; "QBT jobs" = "scripts\sync_jobcodes.py --live"; "CC minute" = "scripts\cc_sync.py --confirm"; "CC nightly" = "scripts\cc_reconcile.py --confirm"
        "OneStep" = "scripts\onestep_sync.py --live"; "QBO Supabase Sync" = "scripts\qbo_sync.py" } }
function global:Get-ScheduledTask { param($TaskName, $TaskPath) foreach ($n in $global:states.Keys) { if (-not $TaskName -or $TaskName -eq $n) {
    [pscustomobject]@{ TaskName = $n; TaskPath = "\"; State = $global:states[$n]; Actions = @([pscustomobject]@{ Execute = "python.exe"; Arguments = $global:args_[$n]; WorkingDirectory = "C:\x" }) } } } }
function global:Disable-ScheduledTask { param($TaskName, $TaskPath) if ($global:refuse) { throw "Access is denied." }; $global:states[$TaskName] = "Disabled" }
function global:Enable-ScheduledTask { param($TaskName, $TaskPath) $global:states[$TaskName] = "Ready" }
function Run($step) { (& $script $step *>&1 | Out-String) }
function Now { ($global:states.Values) -join " " }
function Check($name, $ok, $extra) { if ($ok) { "ok   $name" } else { $global:bad++; "FAIL $name $extra" } }
Reset; $o = Run "off"; Check "off disables exactly the three" ($o -match "RESULT: OK" -and (Now) -eq "Disabled Disabled Disabled Ready Ready Disabled") "$o $(Now)"
$o = Run "off"; Check "safe to repeat" ($o -match "RESULT: OK") $o
$o = Run "on"; Check "on enables exactly the three" ($o -match "RESULT: OK" -and (Now) -eq "Ready Ready Ready Ready Ready Disabled") "$o $(Now)"
Reset; $global:args_["OneStep"] = "scripts\cc_sync.py"; $before = Now; $o = Run "off"; Check "two tasks for one script: nothing changes" ($o -match "STOPPED: expected one" -and (Now) -eq $before) $o
Reset; $global:args_["CC minute"] = "scripts\cc_sync.py; scripts\cc_reconcile.py"; $before = Now; $o = Run "off"; Check "a task that runs more: nothing changes" ($o -match "STOPPED: .*also runs cc_reconcile.py" -and (Now) -eq $before) $o
Reset; $global:refuse = $true; $o = Run "off"; Check "a refusal is reported" ($o -match "STOPPED: Windows wouldn't change") $o
if ($global:bad) { "$($global:bad) FAILED"; exit 1 } else { "ALL PASSED" }
