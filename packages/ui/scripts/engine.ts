// The scripts' own calls to the engine, over Connect with the UI's clients (EngineService, LibraryService), so the
// stills and smoke tests run against any backend the UI does: the mock, `graph-engine dev`, or the Worker.
import type { Json, ListRunsQuery, Signal } from "@graph-engine/core";
import { Client } from "../src/api.ts";
import { engineOverConnect, type StartRun } from "../src/engine-connect.ts";
import { libraryOverConnect } from "../src/library-client.ts";

export function engineAt(base: string) {
  const engine = engineOverConnect(base);
  const library = libraryOverConnect(base);
  return {
    runs: (q: ListRunsQuery) => engine.listRuns(q).then((r) => r.runs),
    run: (id: string) => engine.getRun(id),
    events: (id: string) => engine.listRunEvents(id, 0, 5000),
    start: (req: StartRun) => engine.startRun(req),
    signal: (id: string, signal: Signal) => engine.sendSignal(id, signal),
    /** undefined: the backend keeps no library (the Worker). */
    workflows: () => library.listWorkflows().catch(() => undefined),
    workflow: (id: string) => library.getWorkflow(id).catch(() => undefined),
    nodeTypes: () => library.nodeTypes(),
    /** false: LibraryService is unimplemented here (the Worker), so the UI hides the library's sections. */
    hasLibrary: () => new Client(base).hasLibrary(),
  };
}
export type { Json };
