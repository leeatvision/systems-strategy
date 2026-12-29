# QuickBooks Online sync in Supabase

Replaces the server's `qbo_sync.py` (every minute) and `qbo_reconcile.py` (1:00 AM), and is the one place that holds
the QuickBooks sign-in for Vision Edge too. Same tables, same log, same bookmark, so nothing that reads them changes.

- `install.sql`: what the owner runs, `setup.sql` plus opening it for the switch. `setup.sql`: schema `qbo_auth` (key, lock, timer, hand-over). Idle until its phase is `ready`, then `cloud`.
- `function/index.ts`: edge function `qbo-sync`. Reads QuickBooks only; writes `public.qbo_customers` and its log.
- `qbo-move.ps1`: the steps on the office server. `remove.sql`: takes it all out again.
- `test/run.sh` and `test/move.ps1`: local tests with a pretend QuickBooks.

## Differences from the server's version
- Saves only rows that really differ, so the CompanyCam sync stops rechecking the last customer every minute.
- Signs in about once an hour instead of every minute, because the one-hour access token is reused.
- One job at a time. Stops itself (`conflict`) if it sees the server's sync running.

## Switch
1. The owner runs `install.sql`, which leaves the phase `ready`. (To switch again after going back: `update qbo_auth.state set phase = 'ready' where phase = 'returned';`)
2. On the server: disable both QuickBooks tasks, then `qbo-move.ps1 switch`.
The bookmark is shared, so edits made in between are picked up by the first cloud run.

## Go back
On the server, both tasks still disabled: `qbo-move.ps1 go-back`, then enable both tasks.
If the script can't reach Supabase, the newest key is Vault secret `qbo_auth_refresh_token`. First set the phase to
`returned` and wait 3 minutes, then put that value in `.env`. Never use the key in two places.

## For Vision Edge
- `select qbo_auth.ready()`: false unless Supabase owns the key.
- `select token, company, expires_at from qbo_auth.access()`: a token good for 10+ minutes, or no row.
- POST `functions/v1/qbo-sync`, header `x-qbo-sync-key` = `qbo_auth.get_secret('qbo_auth_call_key')`, body
  `{"job":"sync"}` (answers once saved; waits for a run in progress), `{"job":"token"}`, or
  `{"job":"token","refused":true}` after a 401. Answers `{"ok":true,...}` or `{"ok":false,"status"|"error":...}`.
