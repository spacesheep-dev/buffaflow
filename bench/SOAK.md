# Soak: heap under load

Parked runs touched at random over HTTP, eight at a time, for ten minutes. A touch is one of: read the run, read a
page of its events, resend a signal it has seen (dropped, nothing written), open a live view and leave, a malformed
body, a run that doesn't exist. None of them writes to a journal, so memory should stay flat: a slope is a leak.
Samples are taken every 15 s (after a forced GC, except on the Worker); the tables show one a minute.

`node --expose-gc bench/soak.ts [--store sqlite]` and `node bench/soak-worker.ts`, with `--minutes --runs --rate`.

| Target | Touches | Heap, steady state | Heap slope | RSS, steady state | 5xx |
|---|--:|--:|--:|--:|--:|
| Dev server, memory store | 240,008 | 18.2 to 18.6 MB | +0.026 MB/min | 132 to 134 MB | 0 |
| Dev server, SQLite store | 240,007 | 15.3 to 16.8 MB | +0.169 MB/min | 134 to 137 MB | 0 |
| Worker (Durable Objects, in local workerd) | 234,553 | 39.8 to 112.8 MB | -0.543 MB/min | 1325 to 1382 MB | 0 |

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
- Commit `875c662`, Node v26.12.1, 2026-12-07. 2,000 parked runs, 10 minutes, paced at 400 touches a second.
- 240,007 touches, 400 a second. Answers by status: 200: 204,127, 400: 19,213, 404: 16,667.
- Heap is Node's heap after two forced GCs. SQLite's own memory (a 32 MB page cache, the WAL's index) is outside that heap and shows in RSS.
- The heap rises 1.5 MB after warm-up, the same slope as on `7c29749`, where it was traced to the store's cache of each run's last seq: it also keeps the ids of runs that don't exist (16,667 of them here, about 85 bytes each) and empties itself at 50,000. Bounded, so not a leak, but those ids needn't be kept. Not traced again on this commit.

| | |
|---|--:|
| Heap, first sample | 19.23 MB |
| Heap, last sample | 16.79 MB |
| Heap, steady state (after warm-up): least to most | 15.32 to 16.79 MB |
| Heap slope over the steady state | +0.169 MB a minute |
| RSS, steady state: least to most | 133.6 to 137.1 MB |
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
| 0.00 | 19.23 | 221.7 | 0 |
| 1.00 | 15.07 | 133.1 | 24,007 |
| 2.00 | 15.41 | 133.6 | 48,006 |
| 3.00 | 15.38 | 134.4 | 72,007 |
| 4.00 | 15.95 | 134.9 | 96,007 |
| 5.00 | 15.87 | 135.5 | 120,007 |
| 6.00 | 15.95 | 135.4 | 144,008 |
| 7.00 | 15.99 | 136.0 | 168,008 |
| 8.00 | 16.17 | 135.8 | 192,007 |
| 9.00 | 16.70 | 136.2 | 216,007 |
| 10.00 | 16.79 | 137.1 | 240,007 |

## Worker (Durable Objects, in local workerd)

- The real Worker in `wrangler dev --local`: HTTP to a fetch handler, on to the Engine entrypoint, on to one Durable Object a run (its journal in SQLite on disk), with the host on the same Worker.
- Commit `875c662`, wrangler 4.171.1 (workerd), driven from Node v26.12.1, 2026-12-07. 2,000 parked runs, 10 minutes, paced at 400 touches a second.
- 234,553 touches, 391 a second. Answers by status: 200: 199,481, 400: 18,773, 404: 16,299.
- Heap is the Worker's isolate (every run object, the index and the limiter share it), read over the inspector. No GC is forced first (workerd doesn't answer the inspector's call for one), so a sample includes garbage V8 hasn't collected yet and the line is a sawtooth: read its floor and the slope. RSS is the whole workerd process, SQLite's memory included.
- There is no cache of runs to evict here: a run object leaves memory when workerd evicts it, after about 10 s without a request. At this pace a run is touched every 5 s on average, so most of the objects stay in memory throughout.
- Local workerd doesn't enforce the 128 MB limit, and a deployed Worker spreads objects over many isolates: this shows whether memory grows, not how much a deployed object uses.
- Run objects on disk at the end: 2,000 for 2,000 runs started, so 0 for ids nobody started (16,299 such touches).
- Heap by two-minute window, least to most: 40 to 112, 40 to 105, 55 to 113, 49 to 102 MB. With no forced GC that rules out a fast leak but not a slow one: the floor moves by more than a slow leak would.
- No answer of 429 and none of 500 or more. RSS was 1,325 to 1,382 MB after warm-up, against 1,362 to 1,449 MB on `83d9464`, when each touch of a run that doesn't exist made a run object with an empty SQLite database. A run object now makes its tables only on start, and an id nobody started answers 404 and stores nothing.
- An earlier try found a leak, fixed since: a reader that left a quiet run's live view kept its place, since workerd reports that only when a write fails. In 15 s the run objects held 3,225 dead views (1.2 GB RSS) and answered 429 to 2,783 more. A keep-alive every 15 s (`WATCH_PING_MS`) now frees them.

| | |
|---|--:|
| Heap, first sample | 75.27 MB |
| Heap, last sample | 84.16 MB |
| Heap, steady state (after warm-up): least to most | 39.83 to 112.78 MB |
| Heap slope over the steady state | -0.543 MB a minute |
| RSS, steady state: least to most | 1325.0 to 1382.0 MB |
| Answers of 500 or more | 0 |

| Touch | Count |
|---|--:|
| read the run | 93,979 |
| read events | 46,859 |
| resend a signal | 35,095 |
| open a live view and leave | 23,548 |
| a malformed body | 18,773 |
| a run that doesn't exist | 16,299 |

| Minute | Heap MB | RSS MB | Touches so far |
|--:|--:|--:|--:|
| 0.00 | 75.27 | 844.5 | 0 |
| 1.00 | 63.47 | 1318.7 | 23,577 |
| 2.00 | 65.90 | 1346.6 | 46,347 |
| 3.00 | 66.49 | 1347.6 | 72,002 |
| 4.00 | 39.83 | 1367.2 | 95,981 |
| 5.00 | 105.02 | 1358.6 | 120,007 |
| 6.00 | 84.35 | 1360.4 | 143,522 |
| 7.00 | 80.98 | 1375.7 | 168,006 |
| 8.00 | 64.14 | 1377.9 | 192,004 |
| 9.00 | 70.16 | 1374.6 | 216,007 |
| 10.00 | 84.16 | 1367.1 | 234,553 |
