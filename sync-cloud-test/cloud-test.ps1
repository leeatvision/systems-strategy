# Helper for the cloud sync test. Run on the office server, in PowerShell opened with "Run as administrator".
#
#   cloud-test.ps1 check              looks only: finds the folders, tasks and keys (never shows a key)
#   cloud-test.ps1 onestep            starts the 24-hour OneStep copy. Nothing on the server is paused
#   cloud-test.ps1 quickbooks-start   after BOTH QuickBooks tasks are disabled: lends the sign-in key to the cloud test
#   cloud-test.ps1 quickbooks-finish  ends the cloud test and puts the newest sign-in key back in .env
#
# It never turns tasks on or off. It stops with a plain message, changing nothing, when something isn't as expected.
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet("check", "onestep", "quickbooks-start", "quickbooks-finish")] [string]$Step,
    [string]$QuickBooksFolder, [string]$OneStepFolder
)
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

function Find-Folder($tasks, $script, $given) {
    $candidates = @($given) + @($tasks | ForEach-Object {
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

function Need($values, $names) {
    foreach ($n in $names) { if (-not $values[$n]) { Stop-Here "$n is missing from .env. Nothing was changed." } }
}

function Send-Cloud($values, $action, $data) {
    $body = @{ p_action = $action; p_data = $data } | ConvertTo-Json -Depth 5
    try {
        Invoke-RestMethod -Method Post -Uri ($values.SUPABASE_URL.TrimEnd("/") + "/rest/v1/rpc/sync_test_server") `
            -Headers @{ apikey = $values.SUPABASE_SERVICE_KEY; Authorization = "Bearer $($values.SUPABASE_SERVICE_KEY)" } `
            -ContentType "application/json; charset=utf-8" -Body $Utf8.GetBytes($body) -TimeoutSec 60
    } catch { Stop-Here "Supabase didn't answer as expected ($($_.Exception.Message)). It is safe to run this same step again." }
}

function Confirm-QuickBooksPaused($tasks) {
    $on = @($tasks | Where-Object { $_.State -ne "Disabled" } | ForEach-Object { $_.Name })
    if ($on) { Stop-Here "still on: $($on -join ', '). Disable it in Task Scheduler, then run this step again. Nothing was changed." }
    $busy = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'qbo_(sync|reconcile)\.py' })
    if ($busy) { Stop-Here "a QuickBooks sync is still finishing. Wait a minute, then run this step again. Nothing was changed." }
}

if ($Step -in "check", "onestep") {
    $osTasks = @(Find-SyncTask "onestep_sync.py")
    $osFolder = Find-Folder $osTasks "onestep_sync.py" $OneStepFolder
    $os = Read-Env $osFolder
    $pemFile = Join-Path $osFolder "onestep_private_key.pem"
    Need $os @("ONESTEP_API_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_KEY")
    if (-not (Test-Path -LiteralPath $pemFile)) { Stop-Here "onestep_private_key.pem isn't in $osFolder. Nothing was changed." }
}
if ($Step -ne "onestep") {
    $qbSync = @(Find-SyncTask "qbo_sync.py"); $qbCheck = @(Find-SyncTask "qbo_reconcile.py")
    if (-not $qbSync -or -not $qbCheck) { Stop-Here "I can't find both QuickBooks tasks. Open PowerShell with 'Run as administrator' and try again. Nothing was changed." }
    $qbTasks = $qbSync + $qbCheck
    $qbFolder = Find-Folder $qbTasks "qbo_sync.py" $QuickBooksFolder
    $qb = Read-Env $qbFolder
    Need $qb @("QBO_CLIENT_ID", "QBO_CLIENT_SECRET", "QBO_REFRESH_TOKEN", "QBO_REALM_ID", "SUPABASE_URL", "SUPABASE_SERVICE_KEY")
}

switch ($Step) {
    "check" {
        foreach ($t in $osTasks + $qbTasks) { Write-Host "Task: $($t.Name) ($($t.State))" }
        Write-Host "OneStep folder: $osFolder"; Write-Host "QuickBooks folder: $qbFolder"
        $s = Send-Cloud $qb "status" @{}
        Write-Host "Cloud test: OneStep $($s.onestep), QuickBooks $($s.qbo)"
        Write-Host "RESULT: OK. All keys found. Nothing was changed." -ForegroundColor Green
    }
    "onestep" {
        $r = Send-Cloud $os "onestep_start" @{ onestep_api_key = $os.ONESTEP_API_KEY; onestep_private_key = [IO.File]::ReadAllText($pemFile) }
        if ($r.status -notin "started", "running") { Stop-Here "the cloud side isn't open yet ($($r.status)). Tell Claude." }
        Write-Host "RESULT: OK. The OneStep test is running for 24 hours. Leave the server's tasks on." -ForegroundColor Green
    }
    "quickbooks-start" {
        Confirm-QuickBooksPaused $qbTasks
        for ($i = 1; ; $i++) {
            $r = Send-Cloud $qb "qbo_start" @{ qbo_client_id = $qb.QBO_CLIENT_ID; qbo_client_secret = $qb.QBO_CLIENT_SECRET
                qbo_refresh_token = $qb.QBO_REFRESH_TOKEN; qbo_realm_id = $qb.QBO_REALM_ID }
            if ($r.status -ne "server_active" -or $i -ge 8) { break }
            Write-Host "The server's last sync was under 90 seconds ago. Waiting..."; Start-Sleep -Seconds 15
        }
        if ($r.status -notin "started", "running") { Stop-Here "the cloud test did not start ($($r.status)). The key was not lent. Tell Claude." }
        Write-Host "RESULT: OK. The cloud test has the key. KEEP BOTH QUICKBOOKS TASKS DISABLED until quickbooks-finish says OK." -ForegroundColor Green
    }
    "quickbooks-finish" {
        Confirm-QuickBooksPaused $qbTasks
        for ($i = 1; ; $i++) {
            $r = Send-Cloud $qb "qbo_finish" @{}
            if ($r.status -ne "wait" -or $i -ge 14) { break }
            Write-Host "A cloud run is finishing. Waiting..."; Start-Sleep -Seconds 15
        }
        if ($r.status -ne "ok" -or -not $r.refresh_token) { Stop-Here "no key came back ($($r.status)). Keep both QuickBooks tasks disabled and tell Claude." }
        $new = "$($r.refresh_token)"
        $envFile = Join-Path $qbFolder ".env"
        $lines = [IO.File]::ReadAllLines($envFile)
        if (@($lines | Where-Object { $_ -match '^\s*QBO_REFRESH_TOKEN\s*=' }).Count -ne 1) { Stop-Here ".env doesn't have exactly one QBO_REFRESH_TOKEN line. Keep both tasks disabled and tell Claude." }
        # same log the sync itself keeps, so the key can be recovered from there
        $logDir = Join-Path $qbFolder "output"
        [void][IO.Directory]::CreateDirectory($logDir)
        [IO.File]::AppendAllText((Join-Path $logDir "token_history.log"), ("{0}`t{1}`n" -f [DateTime]::UtcNow.ToString("o"), $new), $Utf8)
        $out = foreach ($line in $lines) { if ($line -match '^\s*QBO_REFRESH_TOKEN\s*=') { "QBO_REFRESH_TOKEN=$new" } else { $line } }
        $tmp = "$envFile.cloudtest.tmp"
        [IO.File]::WriteAllText($tmp, (($out -join "`n") + "`n"), $Utf8)
        [IO.File]::Copy($tmp, $envFile, $true)       # copy over, so the file keeps its permissions
        [IO.File]::Delete($tmp)
        if ((Read-Env $qbFolder).QBO_REFRESH_TOKEN -cne $new) { Stop-Here "the key in .env doesn't match. Keep both tasks disabled and tell Claude." }
        Write-Host "RESULT: OK. The newest key is back on the server. Now enable both QuickBooks tasks." -ForegroundColor Green
    }
}
