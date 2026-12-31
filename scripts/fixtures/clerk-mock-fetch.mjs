import { CLERK_API_ORIGIN, CLERK_MOCK_ORIGIN_ENV } from "./clerk-oauth.mjs";

const mockOriginRaw = process.env[CLERK_MOCK_ORIGIN_ENV];

if (mockOriginRaw) {
  const mockOrigin = new URL(mockOriginRaw).origin;
  const originalFetch = globalThis.fetch;

  const parseInputUrl = (input) => {
    try {
      if (input instanceof URL) return input;
      if (typeof input === "string") return new URL(input);
      if (input instanceof Request) return new URL(input.url);
    } catch {
      return null;
    }
    return null;
  };

  globalThis.fetch = function clerkMockFetch(input, init) {
    const parsed = parseInputUrl(input);
    if (!parsed || parsed.origin !== CLERK_API_ORIGIN) {
      return originalFetch(input, init);
    }

    const target = new URL(`${parsed.pathname}${parsed.search}`, mockOrigin);
    if (input instanceof Request) {
      const method = init?.method ?? input.method;
      const canHaveBody = method !== "GET" && method !== "HEAD";
      const hasInitBody = init !== undefined && Object.prototype.hasOwnProperty.call(init, "body");
      const body = hasInitBody ? init.body : canHaveBody ? input.body : undefined;
      const requestInit = {
        method,
        headers: init?.headers ?? input.headers,
        redirect: init?.redirect ?? input.redirect,
        signal: init?.signal ?? input.signal,
      };
      if (body !== undefined && body !== null) {
        requestInit.body = body;
        requestInit.duplex = init?.duplex ?? input.duplex ?? "half";
      }
      return originalFetch(new Request(target, requestInit));
    }

    return originalFetch(target, init);
  };
}
