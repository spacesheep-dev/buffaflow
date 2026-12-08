// The commands end to end, in this process, on a SQLite file in a temp folder.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/util.ts";
import { startDev } from "../src/dev.ts";
import { cli, hasEngine, runIdIn, tmp } from "./helpers.ts";

describe("usage", () => {
  it("prints help, and exit code 2 for a mistake", async () => {
    expect((await cli("--help")).out).toContain("replay <run.jsonl>");
    const bad = await cli("frobnicate");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('no command "frobnicate"');
    expect((await cli("run")).err).toContain("missing the graph");
  });

  it("scaffolds a graph, and won't overwrite one", async () => {
    const dir = join(tmp(), "hello");
    const made = await cli("new", dir);
    expect(made.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "graph.json"), "utf8")).nodes).toHaveLength(5);
    expect((await cli("new", dir)).code).toBe(2);
    expect((await cli("new", join(tmp(), "Bad Name"))).code).toBe(2);
  });
});

describe.skipIf(!hasEngine)("a run end to end", () => {
  it("runs to a wait, takes a signal, retries, ends done; then history, show, ls, export and replay", { timeout: 20_000 }, async () => {
    const dir = tmp();
    const db = join(dir, "runs.sqlite");
    await cli("new", join(dir, "hello"));
    const g = join(dir, "hello", "graph.json");

    const first = await cli("run", g, "--input", join(dir, "hello", "input.json"), "--db", db);
    expect(first.code, first.err).toBe(0);
    const run = runIdIn(first.out)!;
    expect(first.out).toMatch(/✓ greet +done .*"Hello, Ada!"/);
    expect(first.out).toMatch(/⏸ approve +waits on answer "answer" \{"step":"approve"\}/);
    expect(first.out).toContain(`graph-engine signal ${run} answer '{"step":"approve"}'`);

    const second = await cli("signal", run, "answer", '{"step":"approve","ok":true}', "--db", db);
    expect(second.code, second.err).toBe(0);
    expect(second.out).toMatch(/✗ send +failed \(attempt 1\): rate limited; retry at/);
    expect(second.out).toMatch(/✓ send +done/);
    expect(second.out).toContain("■ run done");

    const history = await cli("history", run, "--db", db);
    expect(history.lines[0]).toContain(`run ${run} started`);
    expect(history.lines.at(-1)).toContain("■ run done");
    const json = await cli("history", run, "--db", db, "--json");
    expect(json.lines.map((l) => JSON.parse(l).seq)).toEqual(json.lines.map((_, i) => i + 1));

    const show = await cli("show", run, "--db", db);
    expect(show.out).toContain(`${run}  done`);
    expect(show.out).toMatch(/send +send +done +2/);

    const ls = await cli("ls", "--db", db);
    expect(ls.out).toContain(run);

    const exported = await cli("export", run, "--db", db);
    const file = join(dir, "run.jsonl");
    writeFileSync(file, exported.out + "\n");
    expect(JSON.parse(exported.lines[0]!)).toEqual({ format: 1, run });
    const replayed = await cli("replay", file);
    expect(replayed.out).toContain("✓");
    expect(replayed.code).toBe(0);

    // A changed journal doesn't match.
    const lines = exported.lines.map((l) => JSON.parse(l));
    const greet = lines.find((e) => e.type === "step_done" && e.step === "greet");
    greet.outputs.greeting = "Hi!";
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
    const bad = await cli("replay", file);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("differs");
  });

  it("cancels a waiting run", { timeout: 10_000 }, async () => {
    const dir = tmp();
    const db = join(dir, "runs.sqlite");
    await cli("new", join(dir, "hello"));
    const first = await cli("run", join(dir, "hello", "graph.json"), "--db", db);
    const run = runIdIn(first.out)!;
    const cancelled = await cli("cancel", run, "--db", db, "--reason", "not today");
    expect(cancelled.out).toContain("■ run cancelled: not today");
    expect((await cli("show", run, "--db", db)).out).toContain("cancelled");
  });

  it("dev serves the API, starts runs with the fixtures and carries them on", { timeout: 20_000 }, async () => {
    const dir = tmp();
    await cli("new", join(dir, "hello"));
    const fixtures = join(dir, "hello", "fixtures.json");
    const graph = JSON.parse(readFileSync(join(dir, "hello", "graph.json"), "utf8"));
    const out: string[] = [];
    const dev = await startDev(parseArgs(["--port", "0", "--db", join(dir, "runs.sqlite"), "--host", fixtures, "--ui", join(dir, "no-ui")]), {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      color: false,
    });
    try {
      const post = (path: string, body: unknown) =>
        fetch(dev.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
      const get = (path: string) => fetch(dev.url + path).then((r) => r.json() as Promise<any>);
      const { run } = await post("/v1/runs", { graph, input: { name: "Bo" }, workflow: "hello" });
      const waitFor = async (status: string) => {
        for (let i = 0; i < 200; i++) {
          const v = await get(`/v1/runs/${run}`);
          if (v.index.status === status) return v;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`run never got to ${status}`);
      };
      await waitFor("waiting");
      // Live views that leave the waiting run, more of them than a run may have open at once (32), over Connect and
      // as Server-Sent Events: each frees its place, so the next one still opens.
      const watchConnect = async (): Promise<number> => {
        const stop = new AbortController();
        const res = await fetch(dev.url + "/graphengine.v1.EngineService/WatchRun", {
          method: "POST", headers: { "content-type": "application/connect+json", "connect-protocol-version": "1" }, signal: stop.signal,
          // One enveloped message: flags 0, the length, then the JSON.
          body: Buffer.concat([Buffer.from([0, 0, 0, 0, Buffer.byteLength(JSON.stringify({ run }))]), Buffer.from(JSON.stringify({ run }))]),
        });
        const text = Buffer.from((await res.body!.getReader().read()).value!).toString();
        stop.abort();
        return text.includes("resource_exhausted") ? 429 : res.status;
      };
      const watchSse = async (): Promise<number> => {
        const stop = new AbortController();
        const res = await fetch(`${dev.url}/v1/runs/${run}/watch`, { signal: stop.signal });
        await res.body!.getReader().read();
        stop.abort();
        return res.status;
      };
      for (let i = 0; i < 40; i++) expect([i, await watchConnect()]).toEqual([i, 200]);
      for (let i = 0; i < 40; i++) expect([i, await watchSse()]).toEqual([i, 200]);
      await post(`/v1/runs/${run}/signal`, { id: "sig_cli_1", name: "answer", payload: { step: "approve", ok: true } });
      // send fails once and retries a second later: the dev timer loop wakes it.
      const done = await waitFor("done");
      expect(done.steps.find((s: { step: string }) => s.step === "send")).toMatchObject({ status: "done", attempts: 2 });
      expect((await get("/v1/runs?failedFirst=1")).runs[0].workflow).toBe("hello");
      expect(await (await fetch(dev.url + "/")).text()).toContain("graph-engine dev");
      expect(out.join("\n")).toContain("■ run done");
    } finally {
      await dev.close();
    }
  });
});
