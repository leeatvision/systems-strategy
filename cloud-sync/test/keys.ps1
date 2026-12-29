# Tests cloud-keys.ps1 with pretend tasks, .env files and Supabase. Run: pwsh test/keys.ps1 <folder holding all the clones>
param($Repos)
$script = Join-Path $PSScriptRoot "../cloud-keys.ps1"
$global:root = Join-Path ([IO.Path]::GetTempPath()) ("keys" + [guid]::NewGuid().ToString("N"))
$envs = @{ "qbt-supabase" = "SUPABASE_URL=https://x.test/`nSUPABASE_SERVICE_KEY=svc-k`nQBT_API_TOKEN=k-1`nONESTEP_API_KEY='k-2'`n"
    "supabase-companycam-sync" = "COMPANYCAM_API_TOKEN=k-3`n"; "vis-supabase-sync" = "VIS_QBT_API_TOKEN=k-4`nONESTEP_API_KEY=k-5`n" }
foreach ($r in $envs.Keys) {
    [void](New-Item -ItemType Directory "$root/$r"); Copy-Item -Recurse "$Repos/$r/scripts" "$root/$r/scripts"; [IO.File]::WriteAllText("$root/$r/.env", $envs[$r])
    if ($r -ne "supabase-companycam-sync") { [IO.File]::WriteAllText("$root/$r/onestep_private_key.pem", "PEM $r") }
}
$f = "$root/qbt-supabase/scripts/reconcile.py"; [IO.File]::WriteAllText($f, [IO.File]::ReadAllText($f).Replace("`n", "`r`n"))   # Windows line endings
$global:body = $null; $global:saved = 7; $global:bad = 0
function global:Get-ScheduledTask { foreach ($t in @(@("sync_incremental.py", "qbt-supabase"), @("cc_sync.py", "supabase-companycam-sync"), @("vis_timeoff_sync.py", "vis-supabase-sync"))) {
    [pscustomobject]@{ TaskName = $t[0]; State = "Ready"; Actions = @([pscustomobject]@{ Execute = "python.exe"; Arguments = "scripts\$($t[0]) --live"; WorkingDirectory = "$global:root/$($t[1])" }) } } }
function global:Invoke-RestMethod { param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec) $global:uri = $Uri; $global:body = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json; [pscustomobject]@{ saved = $global:saved } }
function Run($step) { $global:body = $null; (& $script $step *>&1 | Out-String) }
function Check($name, $ok, $extra) { if ($ok) { "ok   $name" } else { $global:bad++; "FAIL $name $extra" } }
$o = Run "check"; Check "check finds everything, sends nothing, shows no key" ($o -match "RESULT: OK" -and $o -match "All 16 scripts match" -and $o -notmatch "k-\d|PEM|svc" -and -not $global:body) $o
$o = Run "copy"; $d = $global:body.p_data
Check "copy sends the right seven keys" ($o -match "RESULT: OK" -and $o -notmatch "k-\d|PEM|svc" -and $d.qbt_token -eq "k-1" -and $d.onestep_api_key -eq "k-2" -and $d.companycam_token -eq "k-3" -and $d.vis_qbt_token -eq "k-4" -and
    $d.vis_onestep_api_key -eq "k-5" -and $d.onestep_private_key -eq "PEM qbt-supabase" -and $d.vis_onestep_private_key -eq "PEM vis-supabase-sync" -and $global:uri -eq "https://x.test/rest/v1/rpc/cloud_sync_server") $o
Add-Content "$root/vis-supabase-sync/scripts/vis_common.py" "changed = 1"
$o = Run "check"; Check "a script changed on the server is named" ($o -match "Different from the copy on GitHub: vis_common.py") $o
Remove-Item "$root/vis-supabase-sync/onestep_private_key.pem"
$o = Run "copy"; Check "a missing key stops it before anything is sent" ($o -match "STOPPED: I can't find: vis_onestep_private_key" -and -not $global:body) $o
Remove-Item -Recurse -Force $root
if ($global:bad) { "$($global:bad) FAILED"; exit 1 } else { "ALL PASSED" }
