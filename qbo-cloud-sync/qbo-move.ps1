# Moves the QuickBooks Online sync between this server and Supabase.
# Run on the office server, in PowerShell opened with "Run as administrator".
#
#   qbo-move.ps1 check     looks only: finds the folder, both tasks and the keys (never shows a key)
#   qbo-move.ps1 switch    after BOTH QuickBooks tasks are disabled: hands the sign-in key to Supabase, waits for its
#                          first sync and full check, then blanks the old key in .env so this server can't use it again
#   qbo-move.ps1 go-back   ends the cloud sync and puts the newest key back in .env
#
# It never turns tasks on or off. It stops with a plain message when something isn't as expected. Every step is safe to repeat.
param(
    [Parameter(Mandatory = $true, Position = 0)] [ValidateSet("check", "switch", "go-back")] [string]$Step,
    [string]$QuickBooksFolder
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
        Invoke-RestMethod -Method Post -Uri ($values.SUPABASE_URL.TrimEnd("/") + "/rest/v1/rpc/qbo_move_server") `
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

# Replaces the one QBO_REFRESH_TOKEN line, keeping every other line and the file's permissions
function Set-Key($folder, $value) {
    $envFile = Join-Path $folder ".env"
    $lines = [IO.File]::ReadAllLines($envFile)
    if (@($lines | Where-Object { $_ -match '^\s*QBO_REFRESH_TOKEN\s*=' }).Count -ne 1) { Stop-Here ".env doesn't have exactly one QBO_REFRESH_TOKEN line. Keep both tasks disabled and tell Claude." }
    $out = foreach ($line in $lines) { if ($line -match '^\s*QBO_REFRESH_TOKEN\s*=') { "QBO_REFRESH_TOKEN=$value" } else { $line } }
    $tmp = "$envFile.move.tmp"
    [IO.File]::WriteAllText($tmp, (($out -join "`n") + "`n"), $Utf8)
    [IO.File]::Copy($tmp, $envFile, $true)
    [IO.File]::Delete($tmp)
    if ("$((Read-Env $folder).QBO_REFRESH_TOKEN)" -cne $value) { Stop-Here "the key in .env didn't save. Keep both tasks disabled and tell Claude." }
}

$syncTasks = @(Find-SyncTask "qbo_sync.py"); $checkTasks = @(Find-SyncTask "qbo_reconcile.py")
if (-not $syncTasks -or -not $checkTasks) { Stop-Here "I can't find both QuickBooks tasks. Open PowerShell with 'Run as administrator' and try again. Nothing was changed." }
$tasks = $syncTasks + $checkTasks
$folder = Find-Folder $tasks "qbo_sync.py" $QuickBooksFolder
$qb = Read-Env $folder
Need $qb @("QBO_CLIENT_ID", "QBO_CLIENT_SECRET", "QBO_REALM_ID", "SUPABASE_URL", "SUPABASE_SERVICE_KEY")

switch ($Step) {
    "check" {
        foreach ($t in $tasks) { Write-Host "Task: $($t.Name) ($($t.State))" }
        Write-Host "QuickBooks folder: $folder"
        $where = if ($qb.QBO_REFRESH_TOKEN) { "on this server" } else { "not on this server" }
        Write-Host "Sign-in key: $where. Cloud sync: $((Send-Cloud $qb 'status' @{}).status)"
        Write-Host "RESULT: OK. Nothing was changed." -ForegroundColor Green
    }
    "switch" {
        Confirm-QuickBooksPaused $tasks
        $s = Send-Cloud $qb "status" @{}
        if ($s.status -ne "cloud") {
            Need $qb @("QBO_REFRESH_TOKEN")
            for ($i = 1; ; $i++) {
                $s = Send-Cloud $qb "switch" @{ client_id = $qb.QBO_CLIENT_ID; client_secret = $qb.QBO_CLIENT_SECRET
                    refresh_token = $qb.QBO_REFRESH_TOKEN; realm_id = $qb.QBO_REALM_ID }
                if ($s.status -ne "server_active" -or $i -ge 8) { break }
                Write-Host "The server's last sync was under 90 seconds ago. Waiting..."; Start-Sleep -Seconds 15
            }
            if ($s.status -ne "cloud") { Stop-Here "the cloud side didn't take over ($($s.status)). The server still has the key. Enable both QuickBooks tasks again and tell Claude." }
        }
        Write-Host "Supabase has the key. Waiting for its first sync and full check, up to 5 minutes..."
        for ($i = 1; $i -le 20; $i++) {
            $s = Send-Cloud $qb "status" @{}
            if ($s.status -ne "cloud" -or ($s.synced -and $s.checked)) { break }
            Start-Sleep -Seconds 15
        }
        if ($s.status -ne "cloud" -or -not $s.synced -or -not $s.checked) {
            Stop-Here "the cloud sync hasn't succeeded yet ($($s.status) $($s.error)). KEEP BOTH QUICKBOOKS TASKS DISABLED and tell Claude, or run the go-back step."
        }
        Set-Key $folder ""
        Write-Host "RESULT: OK. Supabase now runs the QuickBooks sync. LEAVE BOTH QUICKBOOKS TASKS DISABLED." -ForegroundColor Green
    }
    "go-back" {
        Confirm-QuickBooksPaused $tasks
        for ($i = 1; ; $i++) {
            $s = Send-Cloud $qb "go_back" @{}
            if ($s.status -ne "wait" -or $i -ge 14) { break }
            Write-Host "A cloud run is finishing. Waiting..."; Start-Sleep -Seconds 15
        }
        if ($s.status -ne "ok" -or -not $s.refresh_token) { Stop-Here "no key came back ($($s.status)). Keep both QuickBooks tasks disabled and tell Claude." }
        # same log the sync itself keeps, so the key can be recovered from there
        $logDir = Join-Path $folder "output"
        [void][IO.Directory]::CreateDirectory($logDir)
        [IO.File]::AppendAllText((Join-Path $logDir "token_history.log"), ("{0}`t{1}`n" -f [DateTime]::UtcNow.ToString("o"), $s.refresh_token), $Utf8)
        Set-Key $folder "$($s.refresh_token)"
        Write-Host "RESULT: OK. The newest key is back on the server and the cloud sync has stopped. Now enable both QuickBooks tasks." -ForegroundColor Green
    }
}
