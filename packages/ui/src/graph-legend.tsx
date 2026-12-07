// The key under a graph: which wires carry execution and which data, and on a run, what each node colour means.
export function GraphLegend({ run }: { run: boolean }) {
  return (
    <div class="glegend" aria-label="Legend">
      <span>
        <svg width="22" height="6" aria-hidden="true">
          <path d="M1 3h20" class="wire exec" />
        </svg>
        Execution
      </span>
      <span>
        <svg width="22" height="6" aria-hidden="true">
          <path d="M1 3h20" class="wire data" />
        </svg>
        Data
      </span>
      {run && (
        <>
          <span class="s-done">
            <span class="dot" />
            Done
          </span>
          <span class="s-running">
            <span class="dot" />
            Running
          </span>
          <span class="s-waiting">
            <span class="dot" />
            Waiting
          </span>
          <span class="s-failed">
            <span class="dot" />
            Failed
          </span>
          <span class="s-idle">
            <span class="dot" />
            Not run
          </span>
        </>
      )}
    </div>
  );
}
