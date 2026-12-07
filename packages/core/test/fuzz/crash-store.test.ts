import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ConflictError } from "../../src/contract.ts";
import { CrashStore } from "./crash-store.ts";
import { faultStore, InjectedAppendFailure } from "./fault-store.ts";

describe("append fault injection", () => {
  test("SIGKILL leaves the committed append readable from a fresh process", async () => {
    const directory = mkdtempSync(join(tmpdir(), "graph-kill-"));
    try {
      const script = `
        import { CrashStore } from ${JSON.stringify(new URL("./crash-store.ts", import.meta.url).href)};
        import { faultStore } from ${JSON.stringify(new URL("./fault-store.ts", import.meta.url).href)};
        const inner = new CrashStore(process.argv[1], "run_test");
        const { store } = faultStore(inner, { nth: 1, phase: "after", mode: "kill" });
        await store.append("run_test", [{ type: "state_set", at: 1, field: "count", value: 1 }], 0);
      `;
      const child = spawnSync(process.execPath, [
        "--experimental-strip-types", "--input-type=module", "--eval", script, directory,
      ], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
      if (child.error) throw child.error;
      expect(child.signal, child.stderr).toBe("SIGKILL");
      await expect(new CrashStore(directory, "run_test").read("run_test")).resolves.toEqual([
        { seq: 1, type: "state_set", at: 1, field: "count", value: 1 },
      ]);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test.each(["before", "after"] as const)("%s append trips once at the configured call", async phase => {
    const directory = mkdtempSync(join(tmpdir(), "graph-append-"));
    try {
      const run = "run_test";
      const inner = new CrashStore(directory, run);
      const injection = faultStore(inner, { nth: 2, phase, mode: "throw" });
      const { store } = injection;
      expect(await store.append(run, [{ type: "state_set", at: 1, field: "count", value: 1 }], 0)).toBe(1);
      const batch = [
        { type: "state_set", at: 2, field: "count", value: 2 },
        { type: "state_set", at: 2, field: "count", value: 3 },
      ] as const;
      await expect(store.append(run, [...batch], 1)).rejects.toBeInstanceOf(InjectedAppendFailure);

      expect(injection.fired).toBe(true);
      expect(injection.attempts).toBe(2);
      const durableSeq = phase === "before" ? 1 : 3;
      expect(await new CrashStore(directory, run).lastSeq(run)).toBe(durableSeq);
      await expect(store.append(run, [], 0)).rejects.toBeInstanceOf(ConflictError);
      expect(await store.append(run, [], durableSeq)).toBe(durableSeq);
      await expect(store.read(run, 1, 1)).resolves.toHaveLength(phase === "before" ? 0 : 1);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});
