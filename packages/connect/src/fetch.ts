// Connect where the server is a fetch handler and the client's wire is a fetch function: Workers and their service
// bindings, and tests.
import { createMethodImplSpec, createServiceImplSpec, type ConnectRouter, type ConnectRouterOptions, type Transport } from "@connectrpc/connect";
import { createFetchHandler, createUniversalMethodHandler, createUniversalServiceHandlers, validateUniversalHandlerOptions, type UniversalHandler } from "@connectrpc/connect/protocol";
import { createHandlerFactory } from "@connectrpc/connect/protocol-connect";
import { createConnectTransport } from "@connectrpc/connect-web";

/**
 * A ConnectRouter that speaks the Connect protocol only (binary and JSON), as createConnectRouter does with
 * `grpc: false, grpcWeb: false`, but without importing the gRPC and gRPC-web handlers, so a Worker's bundle doesn't
 * carry them. Our callers (the UI through its host, the CLI, service bindings) all speak Connect.
 */
function connectOnlyRouter(options: ConnectRouterOptions = {}): ConnectRouter {
  // A service's or method's own options (readMaxBytes, …) over the router's, as createConnectRouter merges them.
  const protocols = (own?: Partial<ConnectRouterOptions>) => [createHandlerFactory(validateUniversalHandlerOptions({ ...options, ...own }))];
  const handlers: UniversalHandler[] = [];
  const router: ConnectRouter = {
    handlers,
    service(service, implementation, own) {
      handlers.push(...createUniversalServiceHandlers(createServiceImplSpec(service, implementation), protocols(own)));
      return router;
    },
    rpc(method, impl, own) {
      handlers.push(createUniversalMethodHandler(createMethodImplSpec(method, impl), protocols(own)));
      return router;
    },
  };
  return router;
}

/**
 * A fetch handler for these routes: the Response for a request to one of their paths
 * ("/buffaflow.v1.EngineService/StartRun"), undefined for any other, which the caller routes on. Connect protocol
 * only: a gRPC or gRPC-web request gets 415.
 */
export function fetchHandler(routes: (router: ConnectRouter) => void, options?: ConnectRouterOptions): (req: Request) => Promise<Response> | undefined {
  const router = connectOnlyRouter(options);
  routes(router);
  const byPath = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  return (req) => byPath.get(new URL(req.url).pathname)?.(req);
}

/** Is this a path of a Connect call on one of our services? */
export const isConnectPath = (pathname: string): boolean => pathname.startsWith("/buffaflow.v1.");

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
