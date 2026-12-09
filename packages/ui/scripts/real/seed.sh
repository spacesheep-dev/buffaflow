#!/bin/sh
# Seeds a runs file with the runs the UI's smoke tests and stills expect, on the real engine, then serves it:
#   a failed release (a For each whose 7th item fails 3 times), a failed invoice (a 401, then a reset gets
#   through), onboard waiting a week, approval waiting on an answer (approve or reject), and triage running (its
#   Classify takes 10 minutes).
#
# The graphs and their fixtures go into <dir>/workflows as <id>.json and <id>.fixtures.json, so `buffaflow dev` lists
# them and crates/host.ts (the stand-in host, on <host port>) answers each workflow's steps from its own fixtures and
# lists the data ports those answers show. Each run's workflow is the id, its input the fixtures file's.
#
#   sh packages/ui/scripts/real/seed.sh [dir] [port] [host port]
#   then: node packages/ui/scripts/smoke.ts --base http://127.0.0.1:<port>
#         node packages/ui/scripts/smoke-app.ts --base http://127.0.0.1:<port> --workflow release
# The binary: $BUFFAFLOW_BIN, else crates/target/debug/buffaflow, built if it isn't there.
set -e
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
bf=${BUFFAFLOW_BIN:-$root/crates/target/debug/buffaflow}
[ -x "$bf" ] || (cd "$root/crates" && PATH=$HOME/.cargo/bin:$PATH cargo build -q -p buffaflow)
dir=${1:-$(mktemp -d)}
port=${2:-7431}
hostport=${3:-7450}
mkdir -p "$dir/workflows"
for g in release invoice onboard approval triage; do cp "$here/$g.json" "$here/$g.fixtures.json" "$dir/workflows/"; done
cd "$dir"
nohup node "$root/crates/host.ts" --port "$hostport" --workflows workflows >host.log 2>&1 &
export BUFFAFLOW_HOST="http://127.0.0.1:$hostport"
for i in 1 2 3 4 5 6 7 8 9 10; do curl -s -o /dev/null "http://127.0.0.1:$hostport/calls" && break; sleep 0.5; done
input() { node -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).input ?? {}))' "workflows/$1.fixtures.json" >"$1.input.json"; }
for g in release invoice onboard approval; do
  input $g
  "$bf" run "workflows/$g.json" --workflow $g --input $g.input.json --wait 1s >"$g.log" 2>&1 || true
done
input triage
nohup "$bf" run workflows/triage.json --workflow triage --input triage.input.json --wait 1s >triage.log 2>&1 &
nohup "$bf" dev --port "$port" --workflows workflows >dev.log 2>&1 &
sleep 2
"$bf" ls
echo "runs in $dir; buffaflow dev on http://127.0.0.1:$port (pid $!); the stand-in host on $BUFFAFLOW_HOST"
