# Running the engine locally

`wrangler dev --local` with two Workers in one process: the engine (`../wrangler.toml`) and a stand-in for
Spacesheep's `spacesheep-app` (`dev/wrangler.toml`). The stand-in's `GraphSteps` is the engine's `HOST`: it answers
from core's canned host and `testdata/graphs/approval_resume.host.json`. Its `fetch` proxies to the engine's `Engine`
entrypoint, as Spacesheep proxies the runs UI's routes. Nothing here is deployed, and no Cloudflare login is needed.

```sh
pnpm dev:local        # wrangler dev -c dev/wrangler.toml -c wrangler.toml --local, on http://localhost:8787

G=../../testdata/graphs/approval_resume.json
R=$(jq -n --slurpfile g $G '{scope:"space_test",workflow:"approval_resume",graph:$g[0],input:{}}' \
  | curl -s -X POST localhost:8787/v1/runs -H 'content-type: application/json' -d @- | jq -r .run)
curl -s "localhost:8787/v1/runs?scope=space_test"          # status "waiting", "ask: waiting on answer"
curl -sN localhost:8787/v1/runs/$R/watch &                  # server-sent events, one per journal entry
curl -s -X POST localhost:8787/v1/runs/$R/signal -H 'content-type: application/json' \
  -d '{"id":"a1","name":"answer","payload":{"step":"ask","choice":"approve"}}'
curl -s localhost:8787/v1/runs/$R/journal                   # the same entries as testdata/golden/approval_resume.jsonl
```

The journal matches the golden except for the run id and the times (`at`, `deadline`): this is the wall clock.
