import type { RunId } from "@graph-engine/core";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** "run_" + a ULID: 10 chars of ms time, 16 random, so ids sort by start time. */
export function newRunId(now = Date.now()): RunId {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (const b of bytes) rand += CROCKFORD[b % 32];
  return `run_${time}${rand}`;
}

export const RUN_ID = /^run_[0-9A-HJKMNP-TV-Z]{26}$/;
