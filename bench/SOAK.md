# Soak: heap under load

- Started on commit `059cb11` (the engine, dev server and this script are the same in `a9d8f12`, which was merged while it ran), Node v26.12.1, 2026-12-07.
- 2,000 parked runs behind the dev server's HTTP API, touched at random 8 at a time (paced at 400 a second) for 10 minutes; the engine keeps 256 runs in memory and replays the rest when touched.
- 240,008 touches, 400 a second. Answers by status: 200: 204,127, 400: 19,213, 404: 16,668.
- The store is the memory store: each run's journal is in the heap from the start and no touch writes to one, so a flat line is the expected result and a slope would be a leak.

## Result

| | |
|---|--:|
| Heap after GC, first sample | 22.46 MB |
| Heap after GC, last sample | 18.30 MB |
| Steady state (after warm-up): least to most | 18.18 to 18.57 MB |
| Slope over the steady state | +0.026 MB a minute |
| Answers of 500 or more | 0 |

## Touches

| Touch | Count |
|---|--:|
| read the run | 96,141 |
| read events | 47,949 |
| resend a signal | 35,945 |
| open a live view and leave | 24,092 |
| a malformed body | 19,213 |
| a run that doesn't exist | 16,668 |

## Samples (every 15 s, after two forced GCs)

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
