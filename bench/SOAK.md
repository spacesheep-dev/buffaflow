# Soak: heap under load

Parked runs touched at random over HTTP, eight at a time, for ten minutes. A touch is one of: read the run, read a
page of its events, resend a signal it has seen (dropped, nothing written), open a live view and leave, a malformed
body, a run that doesn't exist. None of them writes to a journal, so memory should stay flat: a slope is a leak.
Samples are taken every 15 s (after a forced GC, except on the Worker); the tables show one a minute.

`node --expose-gc bench/soak.ts [--store sqlite]` and `node bench/soak-worker.ts`, with `--minutes --runs --rate`.

| Target | Touches | Heap, steady state | Heap slope | RSS, steady state | 5xx |
|---|--:|--:|--:|--:|--:|
| Dev server, memory store | 240,008 | 18.2 to 18.6 MB | +0.026 MB/min | 132 to 134 MB | 0 |
| Dev server, SQLite store | 240,007 | 15.3 to 16.9 MB | +0.174 MB/min | 137 to 147 MB | 0 |
| Worker (Durable Objects, in local workerd) | 239,063 | 35.6 to 115.3 MB | +0.539 MB/min | 1362 to 1449 MB | 0 |

## Dev server, memory store

- The dev server's HTTP API over the memory store; the engine keeps 256 runs in memory and replays the rest when touched.
- Commit `059cb11`, Node v26.12.1, 2026-12-07. 2,000 parked runs, 10 minutes, paced at 400 touches a second.
- 240,008 touches, 400 a second. Answers by status: 200: 204,127, 400: 19,213, 404: 16,668.
- Heap is Node's heap after two forced GCs. Each run's journal is in that heap from the start.
- Run on `059cb11`, before this file had three parts; the engine and dev server it ran are unchanged since.

| | |
|---|--:|
| Heap, first sample | 22.46 MB |
| Heap, last sample | 18.30 MB |
| Heap, steady state (after warm-up): least to most | 18.18 to 18.57 MB |
| Heap slope over the steady state | +0.026 MB a minute |
| RSS, steady state: least to most | 131.6 to 133.9 MB |
| Answers of 500 or more | 0 |

| Touch | Count |
|---|--:|
| read the run | 96,141 |
| read events | 47,949 |
| resend a signal | 35,945 |
| open a live view and leave | 24,092 |
| a malformed body | 19,213 |
| a run that doesn't exist | 16,668 |

| Minute | Heap MB | RSS MB | Touches so far |
|--:|--:|--:|--:|
| 0.00 | 22.46 | 224.8 | 0 |
| 1.00 | 18.08 | 131.5 | 24,007 |
| 2.00 | 18.20 | 132.3 | 48,007 |
| 3.00 | 18.22 | 132.9 | 72,008 |
| 4.00 | 18.30 | 132.8 | 96,008 |
| 5.00 | 18.32 | 133.1 | 120,008 |
| 6.00 | 18.31 | 133.5 | 144,008 |
| 7.00 | 18.29 | 133.5 | 168,008 |
| 8.00 | 18.39 | 133.4 | 192,007 |
| 9.00 | 18.41 | 133.6 | 216,007 |
| 10.00 | 18.42 | 133.9 | 240,008 |
| 10.00 | 18.30 | 133.6 | 240,008 |

## Dev server, SQLite store

- The dev server's HTTP API over the SQLite store (a file, WAL, its lock and timer); the engine keeps 256 runs in memory and replays the rest from the file when touched.
- Commit `7c29749`, Node v26.12.1, 2026-12-07. 2,000 parked runs, 10 minutes, paced at 400 touches a second.
- 240,007 touches, 400 a second. Answers by status: 200: 204,127, 400: 19,213, 404: 16,667.
- Heap is Node's heap after two forced GCs. SQLite's own memory (a 32 MB page cache, the WAL's index) is outside that heap and shows in RSS.
- The heap rises 1.7 MB over the ten minutes. It is the store's cache of each run's last seq, which also keeps the ids of runs that don't exist (16,667 of them here, about 85 bytes each) and empties itself at 50,000: touching only runs that don't exist grows it by that much a touch, and every other touch alone is flat. Bounded, so not a leak, but those ids needn't be kept.

| | |
|---|--:|
| Heap, first sample | 19.27 MB |
| Heap, last sample | 16.80 MB |
| Heap, steady state (after warm-up): least to most | 15.31 to 16.85 MB |
| Heap slope over the steady state | +0.174 MB a minute |
| RSS, steady state: least to most | 137.4 to 146.6 MB |
| Answers of 500 or more | 0 |

| Touch | Count |
|---|--:|
| read the run | 96,141 |
| read events | 47,949 |
| resend a signal | 35,945 |
| open a live view and leave | 24,092 |
| a malformed body | 19,213 |
| a run that doesn't exist | 16,667 |

| Minute | Heap MB | RSS MB | Touches so far |
|--:|--:|--:|--:|
| 0.00 | 19.27 | 222.8 | 0 |
| 1.00 | 15.09 | 137.4 | 24,007 |
| 2.00 | 15.31 | 137.4 | 48,007 |
| 3.00 | 15.44 | 138.6 | 72,007 |
| 4.00 | 15.79 | 139.8 | 96,007 |
| 5.00 | 16.07 | 139.6 | 120,005 |
| 6.00 | 15.93 | 140.6 | 144,007 |
| 7.00 | 16.11 | 140.7 | 168,007 |
| 8.00 | 16.19 | 140.7 | 192,008 |
| 9.00 | 16.69 | 141.5 | 216,007 |
| 10.00 | 16.80 | 141.6 | 240,007 |

## Worker (Durable Objects, in local workerd)

- The real Worker in `wrangler dev --local`: HTTP to a fetch handler, on to the Engine entrypoint, on to one Durable Object a run (its journal in SQLite on disk), with the host on the same Worker.
- Commit `83d9464`, wrangler 4.171.1 (workerd), driven from Node v26.12.1, 2026-12-07. 2,000 parked runs, 10 minutes, paced at 400 touches a second.
- 239,063 touches, 398 a second. Answers by status: 200: 203,315, 400: 19,133, 404: 16,615.
- Heap is the Worker's isolate (every run object, the index and the limiter share it), read over the inspector. No GC is forced first (workerd doesn't answer the inspector's call for one), so a sample includes garbage V8 hasn't collected yet and the line is a sawtooth: read its floor and the slope. RSS is the whole workerd process, SQLite's memory included.
- There is no cache of runs to evict here: a run object leaves memory when workerd evicts it, after about 10 s without a request. At this pace a run is touched every 5 s on average, so most of the objects stay in memory throughout.
- Local workerd doesn't enforce the 128 MB limit, and a deployed Worker spreads objects over many isolates: this shows whether memory grows, not how much a deployed object uses.
- Heap by two-minute window, least to most: 39 to 127, 36 to 103, 51 to 112, 46 to 114, 58 to 115 MB. With no forced GC that rules out a fast leak (the first try grew 1 GB a minute, below) but not a slow one: the floor moves by more than a slow leak would.
- RSS rose from about 1,360 MB at minute 2 to about 1,430 MB at minute 6 and stayed between 1,420 and 1,450 MB after. Part of it is the 16,615 touches of a run that doesn't exist: each makes a run object, with an empty SQLite database, for an id nobody started.
- The first try found a leak, fixed before this run: a reader that left a quiet run's live view kept its place, since workerd reports that only when a write fails. In 15 s the run objects held 3,225 dead views (1.2 GB RSS) and answered 429 to 2,783 more. A keep-alive every 15 s (`WATCH_PING_MS`) now frees them: this run has no 429.

| | |
|---|--:|
| Heap, first sample | 39.22 MB |
| Heap, last sample | 63.90 MB |
| Heap, steady state (after warm-up): least to most | 35.60 to 115.35 MB |
| Heap slope over the steady state | +0.539 MB a minute |
| RSS, steady state: least to most | 1361.5 to 1449.2 MB |
| Answers of 500 or more | 0 |

| Touch | Count |
|---|--:|
| read the run | 95,753 |
| read events | 47,765 |
| resend a signal | 35,807 |
| open a live view and leave | 23,990 |
| a malformed body | 19,133 |
| a run that doesn't exist | 16,615 |

| Minute | Heap MB | RSS MB | Touches so far |
|--:|--:|--:|--:|
| 0.00 | 39.22 | 863.4 | 0 |
| 1.00 | 73.02 | 1331.1 | 23,136 |
| 2.00 | 69.11 | 1366.2 | 45,429 |
| 3.00 | 35.60 | 1385.7 | 66,287 |
| 4.00 | 111.95 | 1398.0 | 92,093 |
| 5.00 | 51.18 | 1438.1 | 120,003 |
| 6.00 | 113.80 | 1438.4 | 144,006 |
| 7.00 | 88.43 | 1442.5 | 167,132 |
| 8.00 | 102.78 | 1432.7 | 192,005 |
| 9.00 | 94.10 | 1433.0 | 214,851 |
| 10.00 | 63.90 | 1449.1 | 239,063 |
