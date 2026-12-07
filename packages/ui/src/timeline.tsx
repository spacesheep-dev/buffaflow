// Design B's timeline: one row per step, bars on a time axis, long quiet waits squashed behind a break mark.
import type { RunView } from "@graph-engine/core";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { StepView } from "@graph-engine/core";
import { busyMs, buildScale, fmtClockS, fmtDur, itemRanges, stateClass, stepTitle, type Row, type Scale, type Seg, statusWord } from "./model.ts";

export interface Selection {
  row: number;
  member: number; // which of a packed row's steps
}

interface Props {
  view: RunView;
  rows: Row[];
  segs: Map<string, Seg[]>;
  sel: Selection;
  onSel: (s: Selection) => void;
  zoom: number;
  now: number;
  phone: boolean;
}

export function Timeline({ view, rows, segs, sel, onSel, zoom, now, phone }: Props) {
  const all = [...segs.values()].flat();
  const t1 = view.index.endedAt ?? Math.max(now, ...all.map((g) => g.to));
  const scale = buildScale(all, view.index.startedAt, t1, phone ? 1 : zoom, phone ? 4 : 8);
  const ref = useRef<HTMLDivElement>(null);
  const [trackPx, setTrackPx] = useState(1100);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTrackPx(el.querySelector(".axis .ticks")?.clientWidth ?? 1100));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // keep the selected row in view
  useLayoutEffect(() => {
    ref.current?.querySelector(".lane.sel")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [sel.row]);

  const status = view.index.status;
  const cursor =
    status === "failed" && view.index.endedAt
      ? { x: scale.x(view.index.endedAt), label: `Failed ${fmtClockS(view.index.endedAt)}`, now: false }
      : status === "running" || status === "waiting"
        ? { x: scale.x(now), label: "Now", now: true }
        : undefined;
  const width = zoom > 1 ? `calc(var(--label-w) + (100% - var(--label-w)) * ${zoom})` : "100%";
  const pct = (x: number) => `${(x * 100).toFixed(3)}%`;

  return (
    <div class="wf" ref={ref} tabIndex={0} role="region" aria-label="Timeline: each step over time (↑ ↓ move between steps)">
      <div class="wf-inner" style={phone ? undefined : { width }}>
        <div class="axis">
          <span class="corner">Step</span>
          <div class="ticks">
            {scale.ticks.map((t) => (
              <span key={t.label} style={{ left: pct(t.x) }}>
                {t.label}
              </span>
            ))}
            {scale.breaks.map((b) => (
              <span key={`b${b.x0}`} class="brk" style={{ left: pct((b.x0 + b.x1) / 2) }} title={`${b.label} squashed`}>
                ⋯ {b.label}
              </span>
            ))}
          </div>
        </div>
        <div class="lanes">
          {rows.map((r, i) => (
            <Lane key={r.key} row={r} selected={i === sel.row} segs={segs} scale={scale} trackPx={trackPx * (phone ? 1 : zoom)} name={(s) => stepTitle(view, s)} onPick={(member) => onSel({ row: i, member })} />
          ))}
          <div class="overlay" style={{ position: "absolute", top: "0", bottom: "0", left: phone ? "14px" : "var(--label-w)", right: phone ? "14px" : "0", pointerEvents: "none" }}>
            {scale.ticks.map((t) => (
              <div key={t.label} class="grid" style={{ left: pct(t.x) }} />
            ))}
            {scale.breaks.map((b) => (
              <div key={`b${b.x0}`} class="brkband" style={{ left: pct(b.x0), width: pct(b.x1 - b.x0) }} />
            ))}
            {cursor && (
              <div class={`cursor${cursor.now ? " now" : ""}`} style={{ left: pct(cursor.x) }}>
                <span>{cursor.label}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** What a bar is, for its hover: "Try 2 failed · 1 m · Timed out after 60 s". */
function segText(g: Seg, status: StepView["status"]): string {
  const what =
    g.kind === "fail" ? `Try ${g.attempt ?? 1} failed` : g.kind === "done" ? `Try ${g.attempt ?? 1} done` : g.kind === "run" ? `Try ${g.attempt ?? 1} running`
    : g.kind === "gap" ? "Backoff before the next try" : g.kind === "wait" ? (status === "waiting" ? "Waiting" : "Waited") : "Cancelled";
  return `${what} · ${fmtDur(g.to - g.from)}`;
}

interface Tip {
  x: number; // 0..1 along the track
  title: string;
  lines: string[];
  bad?: boolean;
}

function Lane({ row, selected, segs, scale, trackPx, name, onPick }: { row: Row; selected: boolean; segs: Map<string, Seg[]>; scale: Scale; trackPx: number; name: (s: StepView) => string; onPick: (member: number) => void }) {
  const [tip, setTip] = useState<Tip | null>(null);
  // a packed row's hover says which items it ran, beside its first bar
  const rowTip = (): Tip | null => {
    if (!row.items || row.items.length < 2) return null;
    const first = (segs.get(row.steps[0]!.step) ?? [])[0];
    return { x: first ? scale.x(first.from) : 0, title: row.label, lines: [`Items ${itemRanges(row.items)}`, "One after another, on this row"] };
  };
  const idle = row.status === "not_run";
  const cls = `lane d${Math.min(row.depth, 3)} ${stateClass(row.status)}${selected ? " sel" : ""}${idle ? " idle" : ""}`;
  const pct = (x: number) => `${(x * 100).toFixed(3)}%`;
  const bars: preact.JSX.Element[] = [];
  let endX = 0;
  let total = 0;

  if (row.container) {
    // a For-each: one thin span from its start to its end
    const l = (segs.get(row.steps[0]!.step) ?? []).filter((g) => !g.old);
    const sp = row.span ?? (l.length ? [l[0]!.from, l.at(-1)!.to] : undefined);
    if (sp) {
      const a = scale.x(sp[0]);
      const b = scale.x(sp[1]);
      const kind = row.status === "failed" ? "fail" : row.status === "running" ? "run" : "";
      bars.push(<div key="span" class={`b span ${kind}`} style={{ left: pct(a), width: pct(Math.max(b - a, 0.002)) }} />);
    }
  } else {
    row.steps.forEach((s, m) => {
      const l = segs.get(s.step) ?? [];
      total += busyMs(l);
      l.forEach((g, k) => {
        const a = scale.x(g.from);
        const b = scale.x(g.to);
        endX = Math.max(endX, b);
        const w = b - a;
        const px = w * trackPx;
        let text = "";
        if (g.kind === "fail" && px > 70) {
          const dur = fmtDur(g.to - g.from);
          text = px > 120 ? `try ${g.attempt ?? 1} · ${dur}${k === 0 && /timed out/i.test(g.message ?? "") ? " timeout" : ""}` : `try ${g.attempt ?? 1}`;
        }
        bars.push(
          <div
            key={`${m}.${k}`}
            class={`b ${g.kind}${g.old ? " old" : ""}`}
            style={{ left: pct(a), width: g.kind === "gap" ? pct(w) : `max(3px, ${pct(w)})` }}
            onMouseEnter={() => setTip({ x: a, title: name(s), lines: [segText(g, s.status), ...(g.message ? [g.message] : [])], bad: g.kind === "fail" })}
            onMouseLeave={() => setTip(rowTip())}
            onClick={(e) => {
              e.stopPropagation();
              onPick(m);
            }}
          >
            {text && <span class="in">{text}</span>}
          </div>,
        );
      });
    });
  }

  // the time it took, beside the last bar: for finished rows, and for what still waits
  let after: preact.JSX.Element | undefined;
  const last = row.steps.at(-1);
  const lastSeg = last ? (segs.get(last.step) ?? []).at(-1) : undefined;
  if (!row.container && row.status === "done" && total > 0 && endX < 0.9) {
    after = <span class="bt" style={{ left: `calc(${pct(endX)} + 6px)` }}>{fmtDur(total)}</span>;
  } else if (!row.container && lastSeg?.kind === "wait") {
    const a = scale.x(lastSeg.from);
    const text = `${row.status === "waiting" ? "waiting" : "waited"} ${fmtDur(lastSeg.to - lastSeg.from)}`;
    after =
      endX < 0.82 ? (
        <span class="bt" style={{ left: `calc(${pct(endX)} + 6px)` }}>{text}</span>
      ) : a > 0.2 ? (
        <span class="bt" style={{ right: `calc(${pct(1 - a)} + 6px)` }}>{text}</span>
      ) : undefined;
  }

  return (
    <div class={cls} onClick={() => onPick(0)} onMouseEnter={() => setTip(rowTip())} onMouseLeave={() => setTip(null)}>
      <div class="lbl">
        <span class={`dot ${stateClass(row.status)}`} />
        <span class="sr">{statusWord(row.status)}: </span>
        {row.container ? <b class="t">{row.label}</b> : <span class="t">{row.label}</span>}
        {(row.meta || row.hint) && <span class="k">{row.meta ?? row.hint}</span>}
      </div>
      <div class="track">
        {bars}
        {after}
        {tip && (
          <div class={`tip${tip.bad ? " bad" : ""}`} role="tooltip" style={{ left: pct(tip.x), transform: `translateX(-${(tip.x * 100).toFixed(1)}%)` }}>
            <b>{tip.title}</b>
            {tip.lines.map((l) => (
              <span key={l}>{l}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function Legend() {
  return (
    <div class="legend">
      <span>
        <i style={{ background: "var(--ok)" }} />
        done
      </span>
      <span>
        <i style={{ background: "var(--bad)" }} />
        failed try
      </span>
      <span>
        <i style={{ background: "var(--brand)" }} />
        running
      </span>
      <span>
        <i style={{ background: "repeating-linear-gradient(135deg,var(--warn) 0 3px,transparent 3px 6px)", border: "1px solid var(--warn)" }} />
        waiting
      </span>
      <span>
        <i style={{ border: "1.5px dashed var(--idle)" }} />
        not run
      </span>
      <span class="keys">
        <kbd>←</kbd>
        <kbd>→</kbd> zoom · <kbd>↑</kbd>
        <kbd>↓</kbd> step · <kbd>⏎</kbd> open
      </span>
    </div>
  );
}
