# What telemetry costs

`node bench/telemetry.ts`: the engine on the memory store, so only its own work is timed (the worst case for
overhead). Variants take turns round by round. main A and main B are the same code loaded twice: their gap is the noise.
The cost check (main against unset) runs first, on its own, so the recording variants' garbage can't land on it.

- main: `main` at `2ee29d2`; this branch: `5a32f92`
- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1, on battery
- unset: no telemetry option. off: @graph-engine/otel with no SDK. context: trace context only (the Worker's).
  on: the OpenTelemetry SDK recording every span and metric, spans exported in batches to nowhere.

## linear: main vs unset: 1,000 host steps, 100 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs main A |
|---|---:|---:|---:|---:|---:|
| main A | 4.1 | 3.9–4.6 | 5.6 | 241,752 | 0.0% |
| unset | 4.1 | 3.8–4.4 | 5.3 | 240,984 | 0.3% |
| main B | 4.1 | 3.9–4.5 | 4.9 | 243,436 | -0.7% |

## for_each: main vs unset: 2,000 host steps, 40 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs main A |
|---|---:|---:|---:|---:|---:|
| main A | 11.9 | 11.6–13.0 | 16.4 | 167,741 | 0.0% |
| unset | 12.1 | 11.8–13.0 | 16.9 | 165,528 | 1.3% |
| main B | 11.9 | 11.6–12.2 | 13.0 | 167,744 | -0.0% |

## linear: telemetry modes: 1,000 host steps, 100 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs unset |
|---|---:|---:|---:|---:|---:|
| unset | 4.1 | 3.9–4.3 | 4.6 | 244,300 | 0.0% |
| off | 5.4 | 5.2–5.7 | 6.1 | 184,334 | 32.5% |
| context | 8.9 | 8.6–9.2 | 9.8 | 112,204 | 117.7% |
| on | 13.1 | 12.7–13.5 | 14.1 | 76,253 | 220.4% |

## for_each: telemetry modes: 2,000 host steps, 40 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs unset |
|---|---:|---:|---:|---:|---:|
| unset | 12.1 | 11.8–12.6 | 13.3 | 164,834 | 0.0% |
| off | 15.5 | 15.1–16.1 | 16.6 | 128,656 | 28.1% |
| context | 22.3 | 21.7–22.8 | 24.3 | 89,800 | 83.6% |
| on | 32.6 | 31.8–33.6 | 35.2 | 61,390 | 168.5% |
