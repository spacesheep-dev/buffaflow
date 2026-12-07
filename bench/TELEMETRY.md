# What telemetry costs

`node bench/telemetry.ts`: the engine on the memory store, so only its own work is timed (the worst case for
overhead). Variants take turns round by round. main A and main B are the same code loaded twice: their gap is the noise.
The cost check (main against unset) runs first, on its own, so the recording variants' garbage can't land on it.

- main: `main` at `2ee29d2`; this branch: `811e870`
- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1, on battery
- unset: no telemetry option. off: @graph-engine/otel with no SDK. context: trace context only (the Worker's).
  on: the OpenTelemetry SDK recording every span and metric, spans exported in batches to nowhere.

## linear: main vs unset: 1,000 host steps, 100 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs main A |
|---|---:|---:|---:|---:|---:|
| main A | 4.4 | 4.0–4.8 | 5.5 | 225,806 | 0.0% |
| unset | 4.3 | 4.1–4.6 | 5.5 | 231,469 | -2.4% |
| main B | 4.4 | 4.1–4.9 | 5.7 | 229,294 | -1.5% |

## for_each: main vs unset: 2,000 host steps, 40 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs main A |
|---|---:|---:|---:|---:|---:|
| main A | 12.3 | 11.9–13.5 | 16.6 | 162,801 | 0.0% |
| unset | 12.3 | 12.1–13.6 | 16.2 | 161,994 | 0.5% |
| main B | 12.3 | 12.0–12.6 | 14.7 | 163,037 | -0.1% |

## linear: telemetry modes: 1,000 host steps, 100 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs unset |
|---|---:|---:|---:|---:|---:|
| unset | 4.1 | 3.9–4.3 | 4.8 | 241,256 | 0.0% |
| off | 5.6 | 5.3–5.8 | 6.2 | 178,166 | 35.4% |
| context | 6.2 | 5.8–6.5 | 6.9 | 161,674 | 49.2% |
| on | 12.9 | 12.6–13.4 | 14.1 | 77,267 | 212.2% |

## for_each: telemetry modes: 2,000 host steps, 40 rounds

| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs unset |
|---|---:|---:|---:|---:|---:|
| unset | 12.0 | 11.8–12.3 | 12.9 | 166,475 | 0.0% |
| off | 15.5 | 15.0–15.8 | 16.5 | 129,133 | 28.9% |
| context | 16.4 | 16.0–16.9 | 17.8 | 121,622 | 36.9% |
| on | 31.7 | 31.1–32.9 | 34.1 | 63,088 | 163.9% |
