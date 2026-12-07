#!/bin/sh
# Seeds a runs file with the runs the UI's smoke tests and stills expect, on the real engine, then serves it:
#   a failed release (a For each whose 7th item fails 3 times), a failed invoice (a 401, then a reset gets
#   through), onboard waiting a week, approval waiting on an answer (approve or reject), and triage running (its
#   Classify takes 10 minutes).
#
# The graphs and their fixtures go into <dir>/workflows as <id>.json and <id>.fixtures.json, so the dev server lists
# them, starts a workflow's runs with its own fixtures, and lists the data ports those answers show. Each run's
# workflow is the id.
#
#   sh packages/ui/scripts/real/seed.sh [dir] [port]
#   then: node packages/ui/scripts/smoke.ts --base http://127.0.0.1:<port>
#         node packages/ui/scripts/smoke-app.ts --base http://127.0.0.1:<port> --workflow release
set -e
here=$(cd "$(dirname "$0")" && pwd)
ge="node $here/../../../cli/bin/graph-engine.ts"
dir=${1:-$(mktemp -d)}
port=${2:-7431}
mkdir -p "$dir/workflows"
for g in release invoice onboard approval triage; do cp "$here/$g.json" "$here/$g.fixtures.json" "$dir/workflows/"; done
cd "$dir"
for g in release invoice onboard approval; do
  $ge run "workflows/$g.json" --host "workflows/$g.fixtures.json" --wait 1s >"$g.log" 2>&1 || true
done
nohup $ge run workflows/triage.json --host workflows/triage.fixtures.json --wait 1s >triage.log 2>&1 &
nohup $ge dev --port "$port" --workflows workflows >dev.log 2>&1 &
sleep 2
$ge ls
echo "runs in $dir; graph-engine dev on http://127.0.0.1:$port (pid $!)"
