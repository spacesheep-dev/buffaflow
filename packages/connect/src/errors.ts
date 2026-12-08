import { Code, ConnectError } from "@connectrpc/connect";
import { errorAnswer } from "@graph-engine/core";

const BY_STATUS: Record<number, Code> = {
  400: Code.InvalidArgument,
  403: Code.PermissionDenied,
  404: Code.NotFound,
  409: Code.Aborted,
  413: Code.ResourceExhausted,
  429: Code.ResourceExhausted,
};

/**
 * Our errors as Connect codes (runs.proto's header): invalid -> invalid_argument, not_found, conflict -> aborted,
 * forbidden -> permission_denied, too_large and too_many_watchers -> resource_exhausted, the rest internal.
 * An internal error is ours, not the caller's: they get no internals (the log has them).
 */
export function connectError(err: unknown): ConnectError {
  if (err instanceof ConnectError) return err;
  const e = errorAnswer(err);
  if (e.status >= 500) {
    console.error(err);
    return new ConnectError("internal error", Code.Internal);
  }
  return new ConnectError(e.message, BY_STATUS[e.status] ?? Code.InvalidArgument);
}
