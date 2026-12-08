// Connect where the server is a fetch handler and the client's wire is a fetch function: Workers and their service
// bindings, and tests.
import { createConnectRouter, type ConnectRouter, type ConnectRouterOptions, type Transport } from "@connectrpc/connect";
import { createFetchHandler } from "@connectrpc/connect/protocol";
import { createConnectTransport } from "@connectrpc/connect-web";

/**
 * A fetch handler for these routes: the Response for a request to one of their paths
 * ("/graphengine.v1.EngineService/StartRun"), undefined for any other, which the caller routes on.
 */
export function fetchHandler(routes: (router: ConnectRouter) => void, options?: ConnectRouterOptions): (req: Request) => Promise<Response> | undefined {
  const router = createConnectRouter(options);
  routes(router);
  const byPath = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  return (req) => byPath.get(new URL(req.url).pathname)?.(req);
}

/** Is this a path of a Connect call on one of our services? */
export const isConnectPath = (pathname: string): boolean => pathname.startsWith("/graphengine.v1.");

/**
 * A transport whose wire is something with fetch: a service binding (`fetchTransport(env.HOST)`), or a fetch
 * handler in a test. Binary by default, as between Workers; `json: true` for proto JSON.
 */
export function fetchTransport(to: { fetch(req: Request): Promise<Response> | Response }, options: { baseUrl?: string; json?: boolean } = {}): Transport {
  return createConnectTransport({
    baseUrl: options.baseUrl ?? "https://engine",
    useBinaryFormat: !options.json,
    // Only what a call is made of: the browser options connect-web adds (redirect: "error", mode, credentials) are
    // refused by workerd and mean nothing to a binding.
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      to.fetch(input instanceof Request ? input : new Request(input, { method: init?.method, headers: init?.headers, body: init?.body, signal: init?.signal }))) as typeof fetch,
  });
}
