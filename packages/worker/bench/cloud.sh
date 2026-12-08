#!/usr/bin/env bash
# The bench on Cloudflare itself: both engines deployed as workers.dev Workers, measured, then deleted.
#   BUFFAFLOW_CLOUDFLARE=<token> bench/cloud.sh        (from packages/worker; or through `pointman secrets run`)
#   bench/cloud.sh split        only step 3 (no cold reps), then again with the limiter off: where a For each's time goes
#   REPS=<n>                    For each reps per engine in step 3, each half (default 3)
#   POLL=view                   the For each reps ask for the whole run view every 50 ms, to measure what a poller
#                               costs the run (default status: the status alone, and the whole view once at the end)
#   LIMITS=default              each cold rep also with the Worker's own LIMITS (wrangler.toml: "*" counted per minute,
#                               so every step asks the limiter), first, then with the bench's; its rows are added
#   CLOUDFLARE_ACCOUNT_ID=<id>  only needed when the token sees more than one account.
# 1. Deploys buffaflow-bench-ts and buffaflow-bench-wasm (bench/wrangler.toml with workers_dev on, no routes, the test
#    clock off), each binding only itself.
#    Then waits until each answers GET /bench/rev with its own BENCH_REV, so nothing is measured (split's first warm-up
#    included) while Cloudflare's "nothing here yet" page still answers for the new workers.dev name.
# 2. Cold start, 5 reps, ts and wasm in turn: a new deploy (a new BENCH_REV, so a new version and a new isolate), then
#    GET /bench/rev once a second until the new version answers (up to 3 min). That poll touches neither the Engine nor
#    a run object: its first new answer is the front door's own cold start, and the run object stays unstarted. Then
#    bench/cloud.ts in a new process: the first POST /v1/runs to its first byte, that 10-step run, the same chain warm
#    (in new scopes, then in the first run's), each with the run object's waits on the limiter, the host and the index.
#    A rep whose first POST, or any of whose run objects, still came from the old deploy is shown and left out of the
#    medians (a run object can lag the front door, and with LIMITS=default the old deploy has the other LIMITS).
# 3. For each 10,000 (concurrency 20): one warm-up each, then REPS reps, the engines alternating (ts first on odd reps,
#    wasm first on even). Each with the run object's own account: its calls to the limiter, how many steps ran on a
#    kept slot, how long it waited for the limiter, and what is left of the run's time.
#    split only: then both redeployed with no limit on bench.step (so no limiter calls for it), and the same again.
# 4. Always (trap on EXIT, so a failure or ^C too): deletes both Workers, then lists the account's Workers and deletes
#    through the API any of the two wrangler left (a deploy that failed after its upload), and says whether anything
#    of either, or a Durable Object namespace of theirs, is still there.
# Prints results only: wrangler's own output goes to a temp log, shown only when a step fails. The token is never
# printed: it's exported for wrangler, and curl reads it from a pipe (printf is a builtin, so it isn't in ps either).
set -uo pipefail
set +x
cd "$(dirname "$0")/.."
MODE="${1:-all}"
[ "$MODE" = all ] || [ "$MODE" = split ] || { echo "bench/cloud.sh [split]"; exit 1; }
REPS="${REPS:-3}"
# The Worker's default limits, read from its wrangler.toml so they can't drift from it.
DEFAULT_LIMITS="$(sed -n "s/^LIMITS = '\(.*\)'\$/\1/p" wrangler.toml | head -1)"
COLD_LIMITS="on"
case "${LIMITS:-}" in
  "") ;;
  default) [ -n "$DEFAULT_LIMITS" ] || { echo "No LIMITS in wrangler.toml"; exit 1; }; COLD_LIMITS="default on" ;;  # on last: step 3 runs on it
  *) echo "LIMITS must be default or unset: $LIMITS"; exit 1 ;;
esac
POLL="${POLL:-status}"
[ "$POLL" = view ] || [ "$POLL" = status ] || { echo "POLL must be view or status: $POLL"; exit 1; }
[[ "$REPS" =~ ^[1-9][0-9]*$ ]] || { echo "REPS must be a whole number from 1: $REPS"; exit 1; }
# The vault item BUFFAFLOW_CLOUDFLARE sets CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID) itself.
export CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-${BUFFAFLOW_CLOUDFLARE:-}}"
unset BUFFAFLOW_CLOUDFLARE
[ -n "$CLOUDFLARE_API_TOKEN" ] || { echo "No token: run it through pointman secrets run with BUFFAFLOW_CLOUDFLARE"; exit 1; }

NAMES=(buffaflow-bench-ts buffaflow-bench-wasm)
W="$PWD/node_modules/.bin/wrangler"
CFG="bench/.cloud.toml"            # beside bench/wrangler.toml, so its main paths resolve the same
TMP="$(mktemp -d)" LOG="$TMP/wrangler.log" RES="$TMP/results.jsonl"
COMMIT="$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . ../../crates || echo '+changes')"

api() { # api METHOD PATH: Cloudflare's API with the token from a pipe
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" | curl -sS -K - -X "$1" "https://api.cloudflare.com/client/v4$2"
}
fail() { echo "FAILED: $1"; echo "--- last of wrangler's log:"; tail -25 "$LOG"; exit 1; }

cleanup() {
  set +e
  rm -f "$CFG"
  [ "$DEPLOYING" = 1 ] || { rm -rf "$TMP"; return; }   # nothing was sent to Cloudflare
  echo; echo "== Clean-up"
  # From an empty folder, so no wrangler.toml there can name another Worker.
  for n in "${NAMES[@]}"; do
    if (cd "$TMP" && "$W" delete "$n" --force >>"$LOG" 2>&1); then echo "deleted $n"; else echo "delete $n: wrangler refused (it may never have been made)"; fi
  done
  if [ -n "${ACCOUNT:-}" ]; then
    # A refused or failed list is no proof they're gone: say so instead of "none".
    ok='if .success != true then "CHECK FAILED: Cloudflare didn'"'"'t answer the list" else empty end'
    # wrangler can refuse a Worker that is there: one whose deploy failed after its upload (the script exists, the
    # rest of the deploy doesn't), or while Cloudflare's API is failing. So the list decides, not wrangler: whatever
    # of ours it still shows is deleted through the API itself, and looked for again, up to 5 times 5 s apart.
    for try in 1 2 3 4 5 6; do
      left=$(api GET "/accounts/$ACCOUNT/workers/scripts" | jq -r "$ok"', (.result[]?.id | select(. == "'"${NAMES[0]}"'" or . == "'"${NAMES[1]}"'"))' 2>&1)
      [ -n "$left" ] && [ $try -lt 6 ] || break
      [ $try = 1 ] || sleep 5
      for n in "${NAMES[@]}"; do
        printf '%s\n' "$left" | grep -qFx "$n" || continue
        if [ "$(api DELETE "/accounts/$ACCOUNT/workers/scripts/$n?force=true" | jq -r '.success' 2>/dev/null)" = true ]; then echo "deleted $n through the API (try $try)"; else echo "delete $n through the API: refused (try $try)"; fi
      done
    done
    echo "Workers still there: ${left:-none}"
    ns=$(api GET "/accounts/$ACCOUNT/workers/durable_objects/namespaces?per_page=1000" | jq -r --arg a "${NAMES[0]}" --arg b "${NAMES[1]}" "$ok"', (.result[]? | select(.script == $a or .script == $b) | "\(.id) \(.script) \(.class)")' 2>&1)
    echo "Durable Object namespaces still there: ${ns:-none}"
    [ -z "$left$ns" ] || { echo "--- last of wrangler's log:"; tail -15 "$LOG"; }
  else
    echo "No account id, so the check couldn't run: look for ${NAMES[*]} in the dashboard."
  fi
  rm -rf "$TMP"
}
DEPLOYING=0
trap cleanup EXIT
trap 'exit 130' INT TERM

# The account: the token's only one, unless CLOUDFLARE_ACCOUNT_ID says.
ACCOUNT="${CLOUDFLARE_ACCOUNT_ID:-}"
if [ -z "$ACCOUNT" ]; then
  accts=$(api GET "/accounts?per_page=50" | jq -r '.result[]?.id')
  [ "$(printf '%s\n' "$accts" | grep -c .)" = 1 ] || { ACCOUNT=""; echo "The token sees $(printf '%s\n' "$accts" | grep -c .) accounts: set CLOUDFLARE_ACCOUNT_ID"; exit 1; }
  ACCOUNT="$accts"
fi
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT"

# Both Workers must be new: never deploy over one that's there already.
there=$(api GET "/accounts/$ACCOUNT/workers/scripts" | jq -r '.result[]?.id' | grep -Fx -e "${NAMES[0]}" -e "${NAMES[1]}")
[ -z "$there" ] || { echo "Already on the account, so not touching them: $there"; exit 1; }

(cd ../.. && pnpm -s wasm) >>"$LOG" 2>&1 || fail "pnpm wasm"
# workers_dev on at the top and in [env.wasm] (after each `main =`), the test clock off, the TS Worker renamed.
awk '/ALLOW_TEST_CLOCK/ { next } { gsub(/"buffaflow-bench"/, "\"buffaflow-bench-ts\""); print } /^main = / { print "workers_dev = true" }' \
  bench/wrangler.toml > "$CFG"
grep -q '"buffaflow-bench-wasm"' "$CFG" && [ "$(grep -c '^workers_dev = true' "$CFG")" = 2 ] && ! grep -q '"buffaflow-bench"' "$CFG" || fail "making $CFG"

URL_ts="" URL_wasm="" STARTUP=""   # macOS's bash 3.2: no associative arrays
url() { if [ "$1" = ts ]; then echo "$URL_ts"; else echo "$URL_wasm"; fi; }
ms() { awk -v s="$1" 'BEGIN { printf "%d", s * 1000 }'; }
# wait_rev ts|wasm REV: GET /bench/rev once a second, up to 3 min, until the deploy just made answers. Sets WAITED (s),
# DOOR (first byte of its first answer: a new isolate starting, plus DNS and TLS) and DOOR_WARM (the next answer's, so
# DNS and TLS alone: curl makes a new connection each time). Returns 1 if the new version never answered.
WAITED="" DOOR="" DOOR_WARM=""
wait_rev() {
  local t0=$SECONDS out i
  for i in $(seq 180); do
    out=$(curl -s -w '\n%{time_starttransfer}' "$(url "$1")/bench/rev")
    if [ "$(printf '%s\n' "$out" | head -1)" = "$2" ]; then
      WAITED=$((SECONDS - t0)) DOOR=$(ms "$(printf '%s\n' "$out" | tail -1)")
      DOOR_WARM=$(ms "$(curl -s -o /dev/null -w '%{time_starttransfer}' "$(url "$1")/bench/rev")")
      return 0
    fi
    sleep 1
  done
  WAITED=$((SECONDS - t0)) DOOR="" DOOR_WARM=""
  return 1
}
deploy() { # deploy ts|wasm REV [KEY:VALUE, another var]
  local out s u extra=(--var "BENCH_REV:$2")
  [ -z "${3:-}" ] || extra+=(--var "$3")
  if [ "$1" = wasm ]; then out=$("$W" deploy -c "$CFG" --env wasm "${extra[@]}" 2>&1); s=$?
  else out=$("$W" deploy -c "$CFG" "${extra[@]}" 2>&1); s=$?; fi
  printf '%s\n' "$out" >>"$LOG"
  [ $s = 0 ] || fail "deploy $1"
  STARTUP=$(printf '%s\n' "$out" | grep -Eo 'Worker Startup Time: [0-9]+ ms' | head -1)   # the top level's cost, as Cloudflare measured it
  u=$(printf '%s\n' "$out" | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -1)
  [ -n "$u" ] || fail "no workers.dev URL for $1"
  if [ "$1" = ts ]; then URL_ts=$u; else URL_wasm=$u; fi
}

echo "Buffaflow bench on Cloudflare, from $COMMIT, $(date -u +%Y-%m-%dT%H:%MZ)"
DEPLOYING=1
for e in ts wasm; do deploy $e "$e-0"; done
# A new workers.dev name can take a minute to answer, and until it does Cloudflare's own page answers for it, with a
# 404 as the Worker's / would: so wait for the Worker's own words, its BENCH_REV, 5 times in a row a second apart (one
# answer can come from the first place the route is live while the next request lands where it isn't yet).
for e in ts wasm; do
  wait_rev $e "$e-0" || fail "$e-0 didn't answer in ${WAITED} s"
  ok=0
  for i in $(seq 120); do
    if [ "$(curl -s "$(url $e)/bench/rev")" = "$e-0" ]; then ok=$((ok + 1)); else ok=0; fi
    [ $ok = 5 ] && break
    sleep 1
  done
  [ $ok = 5 ] || fail "$e-0 didn't keep answering"
done
echo "Deployed: $URL_ts $URL_wasm"

[ "$MODE" = split ] || for rep in 1 2 3 4 5; do
  for e in ts wasm; do
    for lim in $COLD_LIMITS; do
      if [ "$lim" = default ]; then rev="$e-$rep-default"; deploy $e "$rev" "LIMITS:$DEFAULT_LIMITS"; else rev="$e-$rep"; deploy $e "$rev"; fi
      # Not answering in 3 min isn't fatal here: the POST's own x-bench-rev then marks the rep, as before.
      wait_rev $e "$rev" || echo "cold $e $rep ($lim): $rev didn't answer in ${WAITED} s"
      node bench/cloud.ts cold --base "$(url $e)" --engine $e --rev "$rev" --limits $lim --waited-s "$WAITED" --door-ms "${DOOR:--1}" --door-warm-ms "${DOOR_WARM:--1}" 2>>"$LOG" | sed -n 's/^CLOUDBENCH //p' >>"$RES" || fail "cold $e $rep ($lim)"
      echo "cold $e $rep, limits $lim: $(tail -1 "$RES") $STARTUP"
    done
  done
done
foreach_reps() { # foreach_reps on|off: a warm-up each, then REPS reps, the engines alternating
  local e rep order
  for e in ts wasm; do node bench/cloud.ts foreach --base "$(url $e)" --engine $e --limits "$1" --poll "$POLL" >/dev/null 2>>"$LOG" || fail "warm-up $e, limiter $1"; done
  for rep in $(seq "$REPS"); do
    if [ $((rep % 2)) = 1 ]; then order="ts wasm"; else order="wasm ts"; fi
    for e in $order; do
      node bench/cloud.ts foreach --base "$(url $e)" --engine $e --limits "$1" --poll "$POLL" 2>>"$LOG" | sed -n 's/^CLOUDBENCH //p' >>"$RES" || fail "for each $e $rep, limiter $1"
      echo "for each $e $rep, limiter $1: $(tail -1 "$RES")"
    done
  done
}
foreach_reps on
# Two runs sharing the slots: with the limiter on only. Pokes are how often one was asked for its slots back.
for e in ts wasm; do
  node bench/cloud.ts pair --base "$(url $e)" --engine $e 2>>"$LOG" | sed -n 's/^CLOUDBENCH //p' >>"$RES" || fail "pair $e"
  echo "pair $e: $(tail -1 "$RES")"
done
if [ "$MODE" = split ]; then
  # No "*" and only bench.capped's own limit: bench.step, the step the For each runs, has no limit, so no limiter calls.
  for e in ts wasm; do deploy $e "$e-nolimit" 'LIMITS:{"bench.capped": {"concurrent": 4}}'; done
  # The old deploy's limits would put the limiter back in: wait until both answer as the new one.
  for e in ts wasm; do wait_rev $e "$e-nolimit" || fail "$e-nolimit didn't answer in ${WAITED} s"; done
  foreach_reps off
fi

echo; echo "== Results (ms; medians, cold over fresh reps only), from $COMMIT, For each polled by $POLL"
jq -rs '
  . as $in |
  def med: sort | .[(length / 2 | floor)];
  def row($label; $mode; $f; $fresh; $lim):
    [$label] + (["ts", "wasm"] | map(. as $e | [$in[] | select(.engine == $e and .mode == $mode and (($fresh | not) or .fresh) and (.limits // "on") == $lim)] |
      if length == 0 then "-" else "\(map(.[$f]) | med)  (\(map(.[$f] | tostring) | join(" ")))" end));
  def row($label; $mode; $f; $fresh): row($label; $mode; $f; $fresh; "on");
  ["", "ts", "wasm"],
  row("Cold: waited for the new version (s)"; "cold"; "waitedS"; true),
  row("Cold: front door, first answer to first byte"; "cold"; "doorMs"; true),
  row("  its next answer (DNS and TLS only)"; "cold"; "doorWarmMs"; true),
  row("Cold: first POST to first byte"; "cold"; "firstByteMs"; true),
  row("Cold: first 10-step run, end to end"; "cold"; "firstRunMs"; true),
  row("Cold: first 10-step run, on the Worker"; "cold"; "firstRunServerMs"; true),
  row("Warm: POST to first byte"; "cold"; "warmFirstByteMs"; true),
  row("Warm: 10-step run, end to end"; "cold"; "warmRunMs"; true),
  row("Warm: 10-step run, on the Worker"; "cold"; "warmRunServerMs"; true),
  row("Warm, same scope: POST to first byte"; "cold"; "sameFirstByteMs"; true),
  row("Warm, same scope: 10-step run, on the Worker"; "cold"; "sameRunServerMs"; true),
  row("Cold run: waiting on the limiter"; "cold"; "firstLimiterMs"; true),
  row("  calls"; "cold"; "firstLimiterCalls"; true),
  row("  step 1 on the Engine'"'"'s slot"; "cold"; "firstLimiterGranted"; true),
  row("Cold run: waiting on the host"; "cold"; "firstHostMs"; true),
  row("  calls"; "cold"; "firstHostCalls"; true),
  row("Cold run: index pushes (beside the run)"; "cold"; "firstIndexMs"; true),
  row("  calls"; "cold"; "firstIndexCalls"; true),
  row("Cold run: the rest (run less limiter and host)"; "cold"; "firstRestMs"; true),
  row("Warm, new scope: waiting on the limiter"; "cold"; "warmLimiterMs"; true),
  row("  calls"; "cold"; "warmLimiterCalls"; true),
  row("  on the host"; "cold"; "warmHostMs"; true),
  row("  the rest"; "cold"; "warmRestMs"; true),
  row("Warm, same scope: waiting on the limiter"; "cold"; "sameLimiterMs"; true),
  row("  calls"; "cold"; "sameLimiterCalls"; true),
  row("  on the host"; "cold"; "sameHostMs"; true),
  row("  the rest"; "cold"; "sameRestMs"; true),
  row("For each 10,000, end to end"; "foreach"; "ms"; false),
  row("For each 10,000, on the Worker"; "foreach"; "serverMs"; false),
  row("  of it, waiting on the limiter"; "foreach"; "limiterMs"; false),
  row("  the rest"; "foreach"; "restMs"; false),
  row("  calls to the limiter"; "foreach"; "limiterCalls"; false),
  row("  steps on a kept slot"; "foreach"; "limiterKept"; false),
  row("  pokes (another run waited)"; "foreach"; "pokes"; false),
  row("  journal entries"; "foreach"; "entries"; false),
  row("  polls answered mid-run"; "foreach"; "polls"; false),
  row("    whole views the run object gave mid-run"; "foreach"; "views"; false),
  row("    their time at the bench door"; "foreach"; "pollsDoorMs"; false),
  row("    their time from here"; "foreach"; "pollsMs"; false),
  row("    their size (KB)"; "foreach"; "pollsKb"; false),
  row("  the whole view at the end"; "foreach"; "lastViewMs"; false),
  row("Two For each 2,000 in one scope, both done"; "pair"; "ms"; false),
  row("  how far apart they ended"; "pair"; "apartMs"; false),
  row("  calls to the limiter (both)"; "pair"; "limiterCalls"; false),
  row("  pokes (both)"; "pair"; "pokes"; false),
  (if any($in[]; .mode == "cold" and .limits == "default") then
    ["Default limits (every step counted per minute):", "", ""],
    row("Cold: first POST to first byte"; "cold"; "firstByteMs"; true; "default"),
    row("Cold: first 10-step run, on the Worker"; "cold"; "firstRunServerMs"; true; "default"),
    row("  waiting on the limiter"; "cold"; "firstLimiterMs"; true; "default"),
    row("  calls"; "cold"; "firstLimiterCalls"; true; "default"),
    row("Warm, new scope: 10-step run, on the Worker"; "cold"; "warmRunServerMs"; true; "default"),
    row("  waiting on the limiter"; "cold"; "warmLimiterMs"; true; "default"),
    row("  calls"; "cold"; "warmLimiterCalls"; true; "default"),
    row("Warm, same scope: POST to first byte"; "cold"; "sameFirstByteMs"; true; "default"),
    row("Warm, same scope: 10-step run, on the Worker"; "cold"; "sameRunServerMs"; true; "default"),
    row("  waiting on the limiter"; "cold"; "sameLimiterMs"; true; "default"),
    row("  calls"; "cold"; "sameLimiterCalls"; true; "default"),
    ["  cold reps left out"] + (["ts", "wasm"] | map(. as $e | [$in[] | select(.engine == $e and .mode == "cold" and (.fresh | not) and .limits == "default")] | length | tostring))
  else empty end),
  (if any($in[]; .limits == "off") then
    row("For each 10,000, limiter off, end to end"; "foreach"; "ms"; false; "off"),
    row("  on the Worker"; "foreach"; "serverMs"; false; "off"),
    row("  calls to the limiter"; "foreach"; "limiterCalls"; false; "off"),
    row("  polls answered mid-run"; "foreach"; "polls"; false; "off"),
    row("    their time at the bench door"; "foreach"; "pollsDoorMs"; false; "off"),
    row("  journal entries"; "foreach"; "entries"; false; "off")
  else empty end),
  ["Cold reps left out (old deploy answered: the POST or a run object)"] + (["ts", "wasm"] | map(. as $e | [$in[] | select(.engine == $e and .mode == "cold" and (.fresh | not) and (.limits // "on") == "on")] | length | tostring))
  | @tsv' "$RES" | column -t -s $'\t'
