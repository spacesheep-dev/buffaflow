#!/bin/sh
# Seeds a runs file with the runs the UI's smoke test and stills expect, on the real engine, then serves it:
#   a failed "Release notes" (a For each whose 7th item fails 3 times), a failed "Invoice totals" (a 401, then a reset
#   gets through), "Onboard new member" waiting a week, and "Triage new issue" running (its Classify takes 10 minutes).
#
#   sh packages/ui/scripts/real/seed.sh [dir] [port]      then: node packages/ui/scripts/smoke.ts --base http://127.0.0.1:<port>
set -e
here=$(cd "$(dirname "$0")" && pwd)
ge="node $here/../../../cli/bin/graph-engine.ts"
dir=${1:-$(mktemp -d)}
port=${2:-7431}
cd "$dir"
for g in release invoice onboard; do $ge run "$here/$g.json" --host "$here/$g.fixtures.json" --wait 1s >"$g.log" 2>&1 || true; done
nohup $ge run "$here/triage.json" --host "$here/triage.fixtures.json" --wait 1s >triage.log 2>&1 &
nohup $ge dev --port "$port" >dev.log 2>&1 &
sleep 2
$ge ls
echo "runs in $dir; graph-engine dev on http://127.0.0.1:$port (pid $!)"
