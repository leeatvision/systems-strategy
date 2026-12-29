# Copies the sign-in keys of the other syncs from this server to Supabase's vault, and checks that the scripts here are
# the ones the cloud copies were made from. Run on the office server, in PowerShell opened with "Run as administrator".
#
#   cloud-keys.ps1 check   looks only
#   cloud-keys.ps1 copy    copies seven keys to Supabase. Nothing on this server changes, and every sync here keeps running
#
# It never shows a key. Safe to repeat.
param([Parameter(Mandatory = $true, Position = 0)] [ValidateSet("check", "copy")] [string]$Step)
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Utf8 = New-Object Text.UTF8Encoding($false)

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
            if ($text -match [regex]::Escape($script)) {
                [pscustomobject]@{ Name = $task.TaskName; State = "$($task.State)"; Text = $text; Folder = "$($a.WorkingDirectory)".Trim('"') }
            }
        }
    }
}

function Find-Folder($tasks, $script) {
    $candidates = @($tasks | ForEach-Object {
        $_.Folder
        foreach ($m in [regex]::Matches($_.Text, '([A-Za-z]:\\[^"\r\n]+?)\\scripts\\' + [regex]::Escape($script))) { $m.Groups[1].Value }
        foreach ($m in [regex]::Matches($_.Text, '([A-Za-z]:\\[^"\r\n]+?)\\venv\\')) { $m.Groups[1].Value }
    })
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath (Join-Path $c "scripts/$script")) -and (Test-Path -LiteralPath (Join-Path $c ".env"))) { return $c }
    }
    Stop-Here "I can't find the folder that holds scripts\$script and .env. Send Claude this line."
}

function Read-Env($folder) {
    $values = @{}
    foreach ($line in [IO.File]::ReadAllLines((Join-Path $folder ".env"))) {
        if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$') { $values[$Matches[1]] = $Matches[2].Trim('"', "'") }
    }
    $values
}

# The first 16 characters of each script's SHA-256, ignoring line endings
$Known = @{
    qbt = @{ 'qbt_common.py' = '9c584627ec779b22'; 'sync_incremental.py' = '215df804c29f2308'; 'sync_jobcodes.py' = 'f7a145726e713a1d'; 'reconcile.py' = 'ba6a160d0598f227'; 'freeze_packets.py' = '26b2a51d335fc130'; 'onestep_common.py' = '99b6ff49d6e2da87'; 'onestep_sync.py' = 'bb1a72a040419b58'; 'onestep_recheck.py' = '63c83b2746da8626' }
    companycam = @{ 'cc_common.py' = '93fbb2607f8dc828'; 'mapping_rules.py' = 'ce7995252278cec3'; 'cc_sync.py' = '6eca375abc369d34'; 'cc_reconcile.py' = '05f5296996ed8db8' }
    vis = @{ 'vis_common.py' = 'c2bf7d9326960038'; 'vis_timeoff_sync.py' = '07d174fffa17bf79'; 'vis_onestep_common.py' = '529f6fa33e2e734c'; 'vis_onestep_pull.py' = '42b27cc2a184677c' }
}
function Get-ScriptHash($file) {
    $text = [IO.File]::ReadAllText($file).Replace("`r`n", "`n").TrimEnd()
    $sha = [Security.Cryptography.SHA256]::Create()
    (($sha.ComputeHash($Utf8.GetBytes($text)) | ForEach-Object { $_.ToString("x2") }) -join "").Substring(0, 16)
}

$folders = @{}; $values = @{}
foreach ($s in @(@("qbt", "sync_incremental.py"), @("companycam", "cc_sync.py"), @("vis", "vis_timeoff_sync.py"))) {
    $tasks = @(Find-SyncTask $s[1])
    if (-not $tasks) { Stop-Here "I can't find the task that runs $($s[1]). Open PowerShell with 'Run as administrator' and try again. Nothing was changed." }
    $folders[$s[0]] = Find-Folder $tasks $s[1]
    $values[$s[0]] = Read-Env $folders[$s[0]]
}
$different = @()
foreach ($g in "qbt", "companycam", "vis") {
    foreach ($name in ($Known[$g].Keys | Sort-Object)) {
        $file = Join-Path $folders[$g] "scripts/$name"
        if (-not (Test-Path -LiteralPath $file) -or (Get-ScriptHash $file) -ne $Known[$g][$name]) { $different += $name }
    }
}
if ($different) { Write-Host "Different from the copy on GitHub: $($different -join ', ')" -ForegroundColor Yellow } else { Write-Host "All 16 scripts match the copies on GitHub." }

$keys = @{
    qbt_token = $values.qbt.QBT_API_TOKEN; onestep_api_key = $values.qbt.ONESTEP_API_KEY
    vis_qbt_token = $values.vis.VIS_QBT_API_TOKEN; vis_onestep_api_key = $values.vis.ONESTEP_API_KEY
    companycam_token = $values.companycam.COMPANYCAM_API_TOKEN
}
foreach ($p in @(@("onestep_private_key", "qbt"), @("vis_onestep_private_key", "vis"))) {
    $file = Join-Path $folders[$p[1]] "onestep_private_key.pem"
    if (Test-Path -LiteralPath $file) { $keys[$p[0]] = [IO.File]::ReadAllText($file) }
}
$missing = @("qbt_token", "vis_qbt_token", "companycam_token", "onestep_api_key", "onestep_private_key", "vis_onestep_api_key", "vis_onestep_private_key" | Where-Object { -not $keys[$_] })
if ($missing) { Stop-Here "I can't find: $($missing -join ', '). Nothing was changed. Send Claude this line." }
$url = $values.qbt.SUPABASE_URL; $service = $values.qbt.SUPABASE_SERVICE_KEY
if (-not $url -or -not $service) { Stop-Here "the Supabase address or key is missing from the QuickBooks Time folder. Nothing was changed." }

if ($Step -eq "check") { Write-Host "RESULT: OK. Found all 7 keys. Nothing was changed." -ForegroundColor Green; exit 0 }
$body = @{ p_action = "keys"; p_data = $keys } | ConvertTo-Json -Depth 5
try {
    $r = Invoke-RestMethod -Method Post -Uri ($url.TrimEnd("/") + "/rest/v1/rpc/cloud_sync_server") -Headers @{ apikey = $service; Authorization = "Bearer $service" } `
        -ContentType "application/json; charset=utf-8" -Body $Utf8.GetBytes($body) -TimeoutSec 60
} catch { Stop-Here "Supabase didn't take the keys ($($_.Exception.Message)). It is safe to run this again." }
if ($r.saved -ne 7) { Stop-Here "Supabase saved $($r.saved) of 7 keys. Tell Claude." }
Write-Host "RESULT: OK. All 7 keys are in Supabase. Leave every task on this server running." -ForegroundColor Green
