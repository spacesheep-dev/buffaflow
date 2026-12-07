import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@graph-engine/core";
import { main, type Io } from "../src/main.ts";

/** Whether the core's createEngine has landed: the end-to-end tests need it. */
export const hasEngine = typeof (core as Record<string, unknown>).createEngine === "function";

export const tmp = (prefix = "ge-cli-") => mkdtempSync(join(tmpdir(), prefix));

/** Run the CLI in this process; returns its exit code and what it printed. */
export async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string; lines: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l), color: false };
  const code = await main(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n"), lines: out.join("\n").split("\n") };
}

export const runIdIn = (text: string) => /run_[0-9A-Z]{26}/.exec(text)?.[0];
