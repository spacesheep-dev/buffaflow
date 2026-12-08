// The bench's own plumbing (bench/bench-host.ts, bench/runs.ts): a failure has to say what it was, not hand back
// Cloudflare's HTML error page for `JSON.parse` to choke on (PROJ-81: "Unexpected token '<'").
import { describe, expect, it } from "vitest";
import front from "../bench/bench-host.ts";
import { readJson } from "../bench/runs.ts";

const envWith = (status: () => Promise<unknown>) =>
  ({ ENGINE: {} as Fetcher, RUN: { getByName: () => ({ status, benchRev: async () => "rev_1", benchViews: async () => ({ views: 4, viewsMs: 9 }) }) } as unknown as DurableObjectNamespace }) as Parameters<typeof front.fetch>[1];

describe("the bench's /bench/spent and readJson", () => {
  it("/bench/spent answers a run object's failure as JSON with its message", async () => {
    const env = envWith(async () => {
      throw new Error("Durable Object reset because its code was updated.");
    });
    const res = await front.fetch(new Request("https://bench.example/bench/spent/run_x"), env);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "Error: Durable Object reset because its code was updated." });
  });

  it("/bench/spent answers the run's entries, its deploy, spent and mid-run views as JSON", async () => {
    const env = envWith(async () => ({ lastSeq: 7, spent: { limiter: 3, limiterCalls: 2, limiterKept: 5 } }));
    const res = await front.fetch(new Request("https://bench.example/bench/spent/run_x"), env);
    expect(await res.json()).toEqual({ entries: 7, rev: "rev_1", limiter: 3, limiterCalls: 2, limiterKept: 5, views: 4, viewsMs: 9 });
  });

  it("readJson fails with the status and the first 200 characters of an answer that isn't JSON", async () => {
    const page = `<!DOCTYPE html><html><head><title>Worker threw exception | bench</title></head><body>${"x".repeat(500)}</body></html>`;
    const err = await readJson(new Response(page, { status: 500 }), "GET /bench/spent/run_x").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("GET /bench/spent/run_x: HTTP 500, not JSON:");
    expect(msg).toContain("Worker threw exception");
    expect(msg).toContain(JSON.stringify(page.slice(0, 200)));
    expect(msg).not.toContain(page.slice(0, 201));
  });

  it("readJson gives back JSON as it is", async () => {
    expect(await readJson(Response.json({ run: "run_x" }), "start")).toEqual({ run: "run_x" });
  });
});
