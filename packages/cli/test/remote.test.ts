// `run --remote` and `replay --remote` against an engine over Connect. Until EngineService is served by the dev
// server, a stand-in here serves the four calls they use, over `graph-engine dev`'s HTTP API, with core's mappers.
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { afterEach, describe, expect, it } from "vitest";
import { journalEntryToProto, runViewToProto, startFromProto, type JournalEntry, type RunView } from "@graph-engine/core";
import { EngineService, ExportJournalResponseSchema, GetRunResponseSchema, ListRunEventsResponseSchema, StartRunResponseSchema, WatchRunResponseSchema } from "@graph-engine/proto";
import { startDev, type DevServer } from "../src/dev.ts";
import { parseArgs } from "../src/util.ts";
import { cli, hasEngine, runIdIn, tmp } from "./helpers.ts";

let dev: DevServer | undefined;
let standIn: Server | undefined;
afterEach(async () => {
  standIn?.close();
  await dev?.close();
  dev = standIn = undefined;
});

/** EngineService's StartRun, GetRun, ListRunEvents, WatchRun and ExportJournal over the dev server's HTTP API. */
async function engineOverConnect(fixtures: string): Promise<{ url: string; http: string }> {
  dev = await startDev(parseArgs(["--port", "0", "--memory", "--quiet", "--host", fixtures, "--ui", join(tmp(), "no-ui")]), { out: () => {}, err: () => {}, color: false });
  const http = dev.url;
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(http + path);
    if (res.status === 404) throw new ConnectError(path, Code.NotFound);
    return (await res.json()) as T;
  };
  const events = async (run: string, after: number) => (await get<{ events: JournalEntry[] }>(`/v1/runs/${run}/events?after=${after}`)).events;
  const routes = (r: ConnectRouter) =>
    r.service(EngineService, {
      async startRun(req) {
        const res = await fetch(`${http}/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(startFromProto(req)) });
        return create(StartRunResponseSchema, (await res.json()) as { run: string; existing: boolean });
      },
      getRun: async (req) => create(GetRunResponseSchema, { run: runViewToProto(await get<RunView>(`/v1/runs/${req.run}`)) }),
      listRunEvents: async (req) => create(ListRunEventsResponseSchema, { events: (await events(req.run, req.afterSeq)).map(journalEntryToProto) }),
      async *watchRun(req, ctx) {
        let after = req.afterSeq;
        while (!ctx.signal.aborted) {
          const page = await events(req.run, after);
          for (const e of page) yield create(WatchRunResponseSchema, { entry: journalEntryToProto(e) });
          after = page.at(-1)?.seq ?? after;
          await new Promise((ok) => setTimeout(ok, 50));
        }
      },
      async *exportJournal(req) {
        const res = await fetch(`${http}/v1/runs/${req.run}/journal`);
        if (res.status === 404) throw new ConnectError(`no run ${req.run}`, Code.NotFound);
        const lines = (await res.text()).split("\n").filter(Boolean);
        for (let i = 0; i < lines.length; i += 3) yield create(ExportJournalResponseSchema, { lines: lines.slice(i, i + 3).join("\n") + "\n" });
      },
    });
  standIn = createServer(connectNodeAdapter({ routes, grpc: false, grpcWeb: false }));
  await new Promise<void>((ok) => standIn!.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`, http };
}

describe.skipIf(!hasEngine)("an engine somewhere else, over Connect", () => {
  it("runs a graph there to its wait, follows it, and replays its journal read from there", { timeout: 20_000 }, async () => {
    const dir = tmp();
    await cli("new", join(dir, "hello"));
    const { url, http } = await engineOverConnect(join(dir, "hello", "fixtures.json"));

    const run1 = await cli("run", join(dir, "hello", "graph.json"), "--remote", url, "--input", '{"name":"Ada"}');
    expect(run1.code, run1.err).toBe(0);
    const run = runIdIn(run1.out)!;
    expect(run1.out).toContain(`run ${run} started`);
    expect(run1.out).toMatch(/✓ greet +done .*"Hello, Ada!"/);
    expect(run1.out).toContain(`${run} is waiting`);
    expect(run1.out).toContain(`it carries on at ${url}`);

    // The journal read back over Connect, page by page, replays to the same entries.
    const replayed = await cli("replay", run, "--remote", url);
    expect(replayed.code, replayed.out + replayed.err).toBe(0);
    expect(replayed.out).toMatch(new RegExp(`✓ ${run}: the engine wrote the same \\d+ entries`));

    // Answered there and carried on to the end (a retry on the way): the whole journal replays too.
    await fetch(`${http}/v1/runs/${run}/signal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "sig_remote_1", name: "answer", payload: { step: "approve", ok: true } }) });
    for (let i = 0; i < 100; i++) {
      if (((await (await fetch(`${http}/v1/runs/${run}`)).json()) as RunView).index.status === "done") break;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    const done = await cli("replay", run, "--remote", url);
    expect(done.out).toMatch(new RegExp(`✓ ${run}: the engine wrote the same \\d+ entries \\(run done\\)`));
  });

  it("says which engine didn't answer, and what it said", async () => {
    const dir = tmp();
    await cli("new", join(dir, "hello"));
    const { url } = await engineOverConnect(join(dir, "hello", "fixtures.json"));
    const missing = await cli("replay", "run_00000000000000000000000000", "--remote", url);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`${url}: NotFound`);
    const nobody = await cli("run", join(dir, "hello", "graph.json"), "--remote", "http://127.0.0.1:9");
    expect(nobody.code).toBe(1);
    expect(nobody.err).toContain("http://127.0.0.1:9: no answer");
    expect((await cli("run", join(dir, "hello", "graph.json"), "--remote", url, "--host", "x.json")).code).toBe(2);
  });
});
