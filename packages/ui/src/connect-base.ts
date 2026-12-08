// What the UI's Connect clients share: a transport that tells "no answer" from an answer that is an error, and
// Connect's errors as the ApiError the screens already show (status, code, message, where).
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { ApiError, OfflineError } from "./api.ts";

/** Connect's codes as the HTTP statuses the screens already tell apart (404 above all). */
const STATUS: Partial<Record<Code, number>> = {
  [Code.InvalidArgument]: 400,
  [Code.FailedPrecondition]: 400,
  [Code.PermissionDenied]: 403,
  [Code.NotFound]: 404,
  [Code.Unimplemented]: 404,
  [Code.Aborted]: 409,
  [Code.ResourceExhausted]: 429,
  [Code.Unavailable]: 503,
};

/**
 * Proto JSON over fetch to `base`. A fetch that fails (offline, nothing listening) throws OfflineError. `onAnswer`
 * hears each response's arrival, before its body: a stream is open once it fires.
 */
export function transportTo(base: string, onAnswer?: (res: Response) => void): Transport {
  const fetchOrOffline: typeof fetch = async (input, init) => {
    let res: Response;
    try {
      res = await fetch(input, init);
    } catch (e) {
      // cancelled by the screen that asked (it was left): not a network that's gone
      if (init?.signal?.aborted) throw e;
      throw new OfflineError(String(input).replace(base, ""), e);
    }
    onAnswer?.(res);
    return res;
  };
  return createConnectTransport({ baseUrl: base, fetch: fetchOrOffline });
}

/** Whatever a call threw, as the UI's errors: OfflineError for no answer, else ApiError. `where` is "Service/Method". */
export function uiError(e: unknown, where: string): Error {
  if (e instanceof OfflineError || e instanceof ApiError) return e;
  const err = ConnectError.from(e);
  if (err.cause instanceof OfflineError) return err.cause;
  if (err.code === Code.Canceled) return err;
  return new ApiError(STATUS[err.code] ?? 500, Code[err.code] ?? "unknown", err.rawMessage, where);
}

/** Runs a call, its errors as uiError's. */
export async function callAs<T>(where: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw uiError(e, where);
  }
}
