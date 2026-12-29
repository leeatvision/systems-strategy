#!/bin/bash
# Puts the workflow and unchanged copies of the server's overnight scripts into a clone of vis-timecard-editor.
# Usage: nightly/build.sh <folder holding all the clones>
set -e
R=$(cd "$1"; pwd); H=$(cd "$(dirname "$0")"; pwd); O=$R/vis-timecard-editor/nightly_syncs
rm -rf "$O"; mkdir -p "$O"/{qbt,vis,companycam}/scripts "$R/vis-timecard-editor/.github/workflows"
cp "$R"/qbt-supabase/scripts/{qbt_common,reconcile,freeze_packets,onestep_common,onestep_recheck}.py "$O/qbt/scripts/"
cp "$R"/vis-supabase-sync/scripts/{vis_common,vis_timeoff_sync,vis_onestep_common,vis_onestep_pull}.py "$O/vis/scripts/"
cp "$R"/supabase-companycam-sync/scripts/{cc_common,mapping_rules,cc_reconcile}.py "$O/companycam/scripts/"
cp "$H/deep_reconcile.py" "$O/qbt/scripts/"; cp "$H/run.py" "$O/"; cp "$H/nightly-syncs.yml" "$R/vis-timecard-editor/.github/workflows/"
printf '.env\n*.pem\noutput/\noutputs/\n' > "$O/.gitignore"
