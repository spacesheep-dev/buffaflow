import { ConflictError, JOURNAL_FORMAT } from "@graph-engine/core";
import { DatabaseSync } from "node:sqlite";
export async function main(argv: string[]): Promise<number> {
  console.log(JOURNAL_FORMAT, new ConflictError("r", 1, 2).message, typeof DatabaseSync, argv);
  return 0;
}
