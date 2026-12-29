"""The nightly QuickBooks Time recheck over 90 days instead of 21, once a week, for edits to older timesheets and shifts.
The recheck itself is the server's reconcile.py, unchanged. GPS keeps its own 7 days, because older points may already be deleted."""
import reconcile

reconcile.TIMESHEET_WINDOW_DAYS = 90
reconcile.main()
