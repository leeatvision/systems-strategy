# Tests qbo-move.ps1 with pretend tasks, .env and Supabase. Run: pwsh test/move.ps1
$script = Join-Path $PSScriptRoot "../qbo-move.ps1"
$root = Join-Path ([IO.Path]::GetTempPath()) ("qbo" + [guid]::NewGuid().ToString("N"))
[void](New-Item -ItemType Directory "$root/scripts"); "x" | Set-Content "$root/scripts/qbo_sync.py"
$start = "QBO_CLIENT_ID=i`nQBO_CLIENT_SECRET=s`nQBO_REFRESH_TOKEN=key-1`nQBO_REALM_ID=1`n# note`nSUPABASE_URL=https://x.test`nSUPABASE_SERVICE_KEY=k`n"
$global:taskState = "Ready"; $global:replies = @{}; $global:calls = @(); $global:bad = 0; $global:procs = @()
function global:Get-ScheduledTask { foreach ($s in "qbo_sync.py", "qbo_reconcile.py") { [pscustomobject]@{ TaskName = "T $s"; State = $global:taskState; Actions = @([pscustomobject]@{ Execute = "python.exe"; Arguments = "scripts\$s --confirm"; WorkingDirectory = "" }) } } }
function global:Get-CimInstance { $global:procs }
function global:Start-Sleep { }
function global:Invoke-RestMethod { param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec)
    $b = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json; $global:calls += $b
    $q = @($global:replies[$b.p_action]); $r = $q[0]; if ($q.Count -gt 1) { $global:replies[$b.p_action] = $q[1..($q.Count - 1)] }; [pscustomobject]$r }
function Run($step) { $global:calls = @(); (& $script $step -QuickBooksFolder $root *>&1 | Out-String) }
function Env { [IO.File]::ReadAllText("$root/.env") }
function Reset { [IO.File]::WriteAllText("$root/.env", $start) }
function Check($name, $ok, $extra) { if ($ok) { "ok   $name" } else { $global:bad++; "FAIL $name $extra" } }
$gone = $start.Replace("QBO_REFRESH_TOKEN=key-1", "QBO_REFRESH_TOKEN=")

Reset; $global:replies = @{ status = @{ status = "ready" } }
$o = Run "check"; Check "check changes nothing and shows no key" ($o -match "RESULT: OK" -and $o -notmatch "key-1" -and (Env) -ceq $start) $o
$o = Run "switch"; Check "switch stops while the tasks are on" ($o -match "STOPPED: still on" -and -not $global:calls) $o
$global:taskState = "Disabled"; $global:procs = @([pscustomobject]@{ CommandLine = "python scripts\qbo_sync.py --confirm" })
$o = Run "switch"; Check "and while a sync is finishing" ($o -match "still finishing" -and -not $global:calls) $o
$global:procs = @()
$global:replies = @{ status = @{ status = "closed" }; switch = @{ status = "closed" } }
$o = Run "switch"; Check "not open yet: key stays on the server" ($o -match "server still has the key" -and (Env) -ceq $start) $o
$global:replies = @{ status = @(@{ status = "ready" }, @{ status = "cloud"; synced = $false; checked = $false }, @{ status = "cloud"; synced = $true; checked = $true }); switch = @(@{ status = "server_active" }, @{ status = "cloud" }) }
$o = Run "switch"; $sent = @($global:calls | Where-Object p_action -eq "switch")
Check "switch waits, hands over all four keys, then blanks only the key" ($o -match "RESULT: OK" -and (Env) -ceq $gone -and $sent.Count -eq 2 -and $sent[1].p_data.refresh_token -eq "key-1" -and $sent[1].p_data.realm_id -eq "1") $o
$global:replies = @{ status = @{ status = "cloud"; synced = $true; checked = $true } }
$o = Run "switch"; Check "repeating it sends no key" ($o -match "RESULT: OK" -and -not ($global:calls | Where-Object p_action -eq "switch")) $o
Reset; $global:replies = @{ status = @(@{ status = "ready" }, @{ status = "cloud"; synced = $false; checked = $false; error = "HTTP 500" }); switch = @{ status = "cloud" } }
$o = Run "switch"; Check "cloud sync fails: says keep disabled, .env untouched" ($o -match "KEEP BOTH" -and $o -match "HTTP 500" -and (Env) -ceq $start) $o
[IO.File]::WriteAllText("$root/.env", $gone)
$global:replies = @{ go_back = @(@{ status = "wait" }, @{ status = "ok"; refresh_token = "key-9" }) }
$o = Run "go-back"; Check "go-back writes the newest key and logs it" ($o -match "RESULT: OK" -and $o -notmatch "key-9" -and (Env) -ceq $start.Replace("key-1", "key-9") -and (Get-Content "$root/output/token_history.log") -match "key-9") $o
$global:replies = @{ go_back = @{ status = "conflict" } }; $before = Env
$o = Run "go-back"; Check "no key back: .env untouched" ($o -match "no key came back" -and (Env) -ceq $before) $o
$global:taskState = "Ready"; $o = Run "go-back"; Check "go-back stops while the tasks are on" ($o -match "still on" -and -not $global:calls) $o
Remove-Item -Recurse -Force $root
if ($global:bad) { "$($global:bad) FAILED"; exit 1 } else { "ALL PASSED" }
