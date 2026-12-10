// A stand-in for the portable launcher's loopback API. Installs a global fetch
// that answers `/api/storage/{systemId}/{action}` from the handler named by the
// action, and any other launcher path (such as `/api/session-upgrade`) from the
// handler named by the whole path. It records every request, so services that
// talk to a portable root can run under node without the C# launcher.

export type LauncherRequest = {
  method: string;
  action: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
};

/** A handler may also return a promise, to answer after other requests (for example, progress polls). */
export type LauncherHandler = (request: LauncherRequest) => unknown;

export type FakeLauncher = {
  requests: LauncherRequest[];
  restore: () => void;
};

/** Pass `'*'` as the system id to answer storage requests for any system, such as a provisional one. */
export function installFakeLauncher(
  systemId: string,
  handlers: Record<string, LauncherHandler>
): FakeLauncher {
  const previous = globalThis.fetch,
    requests: LauncherRequest[] = [],
    prefix =
      systemId === '*' ? /^\/api\/storage\/[^/]+\// : new RegExp(`^/api/storage/${systemId}/`);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1');
    const text = typeof init?.body === 'string' ? init.body : undefined,
      request: LauncherRequest = {
        method: init?.method ?? 'GET',
        action: url.pathname.replace(prefix, ''),
        query: url.searchParams,
        headers: new Headers(init?.headers),
        body: text === undefined ? undefined : JSON.parse(text)
      };
    requests.push(request);
    const handler = handlers[request.action];
    if (!handler) return new Response('not found', { status: 404 });
    const result = await handler(request);
    return result instanceof Response
      ? result
      : new Response(JSON.stringify(result ?? {}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
  }) as typeof fetch;
  return { requests, restore: () => (globalThis.fetch = previous) };
}
