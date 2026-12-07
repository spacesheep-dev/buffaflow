# What telemetry costs

`node bench/telemetry.ts`: the engine on the memory store, so only its own work is timed (the worst case for
overhead). Variants take turns round by round. main A and main B are the same code: their gap is the noise.
The cost check (main against unset) runs first, on its own, so the recording variants' garbage can't land on it.

- main: `main` at `2ee29d2`; this branch: `e7c5859`
- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1, on battery
- unset: no telemetry option. off: @graph-engine/otel with no SDK. context: trace context only (the Worker's).
  on: the OpenTelemetry SDK recording every span and metric, spans exported in batches to nowhere.

## linear: main vs unset: 1,000 host steps, 40 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs main A |
|---|---:|---:|---:|---:|---:|
| main A | 4.2 | 3.8–4.5 | 5.6 | 235,811 | 0.0% |
| unset | 5.1 | 4.8–5.6 | 6.6 | 195,582 | 20.6% |
| main B | 4.2 | 3.7–4.6 | 6.6 | 236,016 | -0.1% |

## for_each: main vs unset: 2,000 host steps, 20 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs main A |
|---|---:|---:|---:|---:|---:|
| main A | 12.9 | 12.3–13.5 | 15.7 | 155,390 | 0.0% |
| unset | 13.0 | 12.7–13.6 | 15.7 | 154,435 | 0.6% |
| main B | 12.8 | 12.5–13.4 | 16.4 | 155,928 | -0.3% |

## linear: telemetry modes: 1,000 host steps, 40 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs unset |
|---|---:|---:|---:|---:|---:|
| unset | 4.4 | 4.2–4.8 | 5.1 | 227,691 | 0.0% |
| off | 5.9 | 5.5–6.5 | 7.8 | 169,607 | 34.2% |
| context | 9.3 | 8.9–9.8 | 11.2 | 107,304 | 112.2% |
| on | 13.6 | 13.0–14.7 | 18.6 | 73,575 | 209.5% |

## for_each: telemetry modes: 2,000 host steps, 20 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs unset |
|---|---:|---:|---:|---:|---:|
| unset | 12.2 | 12.0–12.5 | 12.7 | 163,999 | 0.0% |
| off | 15.2 | 14.6–15.8 | 16.3 | 131,624 | 24.6% |
| context | 22.1 | 21.6–22.7 | 23.2 | 90,703 | 80.8% |
| on | 31.7 | 31.1–33.3 | 35.9 | 63,055 | 160.1% |
