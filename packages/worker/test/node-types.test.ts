import { describe, expect, it } from "vitest";
import type { Graph, JournalEntry } from "@buffaflow/core";
import type { Steps } from "../src/env.ts";
import { chain, engine, ledger, start, untilStatus } from "./helpers.ts";

/** ev -> m (the maker's own test.made, echoing x) */
const made = (type = "test.made"): Graph => ({
  version: "v1",
  nodes: [{ id: "ev", type: "test.start" }, { id: "m", type }],
  wires: [{ from: { node: "ev", port: "then" }, to: { node: "m", port: "run" } }, { from: { node: "ev", port: "x" }, to: { node: "m", port: "value" } }],
});

const startedWith = async (run: string) => {
  const [first] = (await engine.listRunEvents(run, 0, 1)) as JournalEntry[];
  if (first?.type !== "run_started") throw new Error("no run_started");
  return first.nodeTypes;
};

describe("node types per run", () => {
  it("asks the host with the run's actor and scope, so two makers' runs get their own types", async () => {
    const scope = "makers_two";
    const ada = await start(made(), { x: 1 }, scope, { actor: { maker: "ada" } });
    const bo = await start(made(), { x: 2 }, scope, { actor: { maker: "bo" } });
    expect((await untilStatus(ada.run, ["done", "failed"])).index.status).toBe("done");
    expect((await untilStatus(bo.run, ["done", "failed"])).index.status).toBe("done");

    // Each run pinned its own maker's version: ada's answer, fetched first, was never served to bo's run.
    expect((await startedWith(ada.run))["test.made"]).toBe("ada-1");
    expect((await startedWith(bo.run))["test.made"]).toBe("bo-1");

    const calls = await ledger().typeCalls(scope);
    expect(calls.map((c) => c.actor)).toEqual([{ maker: "ada" }, { maker: "bo" }]);
    expect(calls.every((c) => c.scope === scope && c.names.includes("test.made"))).toBe(true);

    // A type only ada has: bo's run doesn't know it.
    const adaOnly = await start(made("test.ada_only"), { x: 3 }, scope, { actor: { maker: "ada" } });
    expect((await untilStatus(adaOnly.run, ["done", "failed"])).index.status).toBe("done");
    const boOnly = await start(made("test.ada_only"), { x: 4 }, scope, { actor: { maker: "bo" } });
    expect((await untilStatus(boOnly.run, ["done", "failed"])).index.status).toBe("failed");
  });

  it("works with a host that ignores the actor and scope", async () => {
    // The fake's old registry takes names only, as a host from before the change does: it is sent the extra
    // arguments and doesn't read them.
    const scope = "space_oldhost";
    const { run } = await start(chain, { x: 40 }, scope, { actor: { maker: "ada" } });
    const view = await untilStatus(run, ["done", "failed"]);
    expect(view.index.status).toBe("done");
    expect(await ledger().typeCalls(scope)).toEqual([{ names: ["test.start", "test.echo", "test.add"], actor: { maker: "ada" }, scope }]);

    // And such a host still type-checks as Steps.
    const old: Pick<Steps, "nodeTypes"> = { nodeTypes: async (names: string[]) => names.map(() => ({ name: "x", kind: "action", version: "1", inputs: [], outputs: [] })) };
    expect(await old.nodeTypes(["a"], { maker: "ada" }, scope)).toHaveLength(1);
  });
});
