// Small pure helpers: durations, JSON equality and size, secrets, the journal's canonical key order.
import type { BlobRef, JournalEntry, Json } from "./contract.ts";

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;

/** "30s", "1.5s", "5m", "366d" -> ms. undefined when it isn't a duration. */
export function parseDuration(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const m = DURATION.exec(text);
  if (!m) return undefined;
  return Math.round(Number(m[1]) * UNIT_MS[m[2]!]!);
}

export const MAX_WAIT_MS = 366 * 86_400_000;

export function isObject(v: unknown): v is { [key: string]: Json } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

/** A signal matches when every key of `where` is in the payload with a deeply equal value. */
export function contains(payload: Json | undefined, where: Record<string, Json> | undefined): boolean {
  if (!where) return true;
  let obj: { [key: string]: Json } | undefined;
  for (const k of Object.keys(where)) {
    if (!obj) {
      if (!isObject(payload)) return false;
      obj = payload;
    }
    if (!Object.prototype.hasOwnProperty.call(obj, k) || !deepEqual(obj[k], where[k])) return false;
  }
  return true;
}

export function isBlobRef(v: unknown): v is BlobRef {
  if (!isObject(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.blob !== "string" || typeof o.bytes !== "number" || !o.blob.startsWith("sha256:")) return false;
  return Object.keys(o).length === 2;
}

/**
 * The few globals the core uses, present in Node, Workers and browsers alike. Reached through globalThis with our own
 * types, so the core compiles with no platform's type package, and inside a package that has one.
 */
export const platform = globalThis as unknown as {
  crypto: { getRandomValues(array: Uint8Array): Uint8Array; subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
  setTimeout(fn: () => void, ms?: number): unknown;
  clearTimeout(handle: unknown): void;
  TextEncoder: new () => { encode(text: string): Uint8Array };
  TextDecoder: new () => { decode(bytes: Uint8Array): string };
};

const encoder = new platform.TextEncoder();
const decoder = new platform.TextDecoder();
export const utf8 = (s: string): Uint8Array => encoder.encode(s);
export const fromUtf8 = (b: Uint8Array): string => decoder.decode(b);

/**
 * `o[key] = value` as an own key whatever the key is: a plain `o["__proto__"] = v` sets the object's prototype and the
 * value is lost. The object keeps Object's prototype, so it still crosses a Workers RPC call (which refuses one with
 * none) and reads as JSON.parse would give it.
 */
export function setOwn<T>(o: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
  else o[key] = value;
}

/**
 * Is this value's JSON over `limit` bytes? Walks the value and stops at the limit, so a small value costs a short
 * walk and no string; only values near the limit are serialised.
 */
export function jsonOver(v: Json, limit: number): boolean {
  // chars is a lower bound on bytes; 6 * chars an upper bound (a control character or half a surrogate pair is written
  // as \u0001, 6 bytes for one character; any other character is at most 3 bytes of UTF-8).
  const chars = roughChars(v, limit + 1);
  if (chars > limit) return true;
  if (chars * 6 <= limit) return false;
  return utf8(JSON.stringify(v)).length > limit;
}

/** The characters JSON writes for a number. A whole number from 0 up is its digits, counted without making the text. */
function numberChars(v: number): number {
  if (v >= 0 && v < 1e15 && Math.floor(v) === v) {
    let n = 1;
    for (let x = 10; v >= x; x *= 10) n++;
    return n;
  }
  return Number.isFinite(v) ? String(v).length : 4;
}

/** A lower bound on JSON.stringify(v).length, cut short once it passes `stop`. */
export function roughChars(v: Json, stop: number): number {
  if (v === null) return 4;
  switch (typeof v) {
    case "string":
      return v.length + 2;
    case "number":
      // As JSON writes it: counted as 1, a list of long numbers (up to 24 characters each) passed the limit unseen.
      return numberChars(v);
    case "boolean":
      return 4;
  }
  let n = 2;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      n += roughChars(v[i]!, stop - n);
      if (n > stop) return n;
    }
    return n;
  }
  // Own keys only, as Object.keys gives them, without its list: this runs for every step's input and outputs.
  for (const k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
    n += k.length + 3 + roughChars(v[k]!, stop - n);
    if (n > stop) return n;
  }
  return n;
}

// ---------- secrets ----------

const SECRET_WORDS = new Set([
  "secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "key", "keys", "apikey", "apikeys",
  "authorization", "credential", "credentials",
]);
const secretNames = new Map<string, boolean>();

/** A key "named like" a secret: one of its words (split at _ - . space and camelCase) is secret, token, key… */
export function isSecretName(name: string): boolean {
  let hit = secretNames.get(name);
  if (hit === undefined) {
    hit = false;
    const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
    for (const w of words) if (SECRET_WORDS.has(w)) hit = true;
    if (secretNames.size < 10_000) secretNames.set(name, hit);
  }
  return hit;
}

export const REMOVED = "[removed]";

/** A copy with every value under a secret-named key replaced, at any depth. */
export function redact(v: Json): Json {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map(redact);
  const out: { [key: string]: Json } = {};
  for (const k of Object.keys(v)) out[k] = isSecretName(k) ? REMOVED : redact(v[k]!);
  return out;
}

// ---------- canonical journal lines ----------

const BASE_KEYS = ["seq", "at", "type"];
const KEYS: Record<string, string[]> = {
  run_started: ["format", "run", "scope", "workflow", "trace", "graph", "input", "startKey", "actor", "nodeTypes"],
  step_started: ["step", "node", "input", "key", "attempt"],
  step_done: ["step", "outputs", "port", "next"],
  step_waiting: ["step", "wait", "deadline"],
  step_failed: ["step", "attempt", "message", "then"],
  signal_received: ["signal"],
  signal_taken: ["signalId", "step"],
  step_timed_out: ["step", "port", "next"],
  job_cancel_requested: ["step", "job"],
  step_reset: ["step", "by", "actor"],
  state_set: ["field", "value"],
  run_ended: ["status", "reason", "outputs"],
};

/** One JSONL line for an entry: keys in the contract's order, whatever order a store gave them back in. */
export function entryLine(e: JournalEntry): string {
  const src = e as unknown as Record<string, Json | undefined>;
  const out: Record<string, Json> = {};
  for (const k of BASE_KEYS) if (src[k] !== undefined) out[k] = src[k]!;
  for (const k of KEYS[e.type] ?? []) if (src[k] !== undefined) out[k] = src[k]!;
  for (const k of Object.keys(src)) if (!(k in out) && src[k] !== undefined) out[k] = src[k]!;
  return JSON.stringify(out);
}

export class EngineError extends Error {
  code: "not_found" | "invalid" | "conflict";
  constructor(code: "not_found" | "invalid" | "conflict", message: string) {
    super(message);
    this.code = code;
    this.name = "EngineError";
  }
}
