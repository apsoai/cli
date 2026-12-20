import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

type Creds = {
  tokens: { accessToken: string; refreshToken: string; expiresAt: string };
  user: { id: string; email: string };
};

const initialCreds = (): Creds => ({
  tokens: {
    accessToken: "token-1",
    refreshToken: "refresh-1",
    expiresAt: "2099-01-01T00:00:00.000Z",
  },
  user: { id: "user-1", email: "user@example.com" },
});

let stored: Creds | null = initialCreds();

jest.mock("../../../src/lib/config", () => ({
  globalConfig: { read: () => ({ apiUrl: "https://api.test" }) },
  credentials: {
    read: () => stored,
    write: (c: Creds) => {
      stored = c;
    },
    clear: () => {
      stored = null;
    },
    needsRefresh: () => false,
  },
  projectLink: { read: () => null },
}));

import { api, ApiClientError } from "../../../src/lib/api/client";
import { githubApi } from "../../../src/lib/api/services";

type Call = { url: string; method: string; headers: Record<string, string> };
type Handler = (url: string, init: RequestInit, call: number) => Promise<Response>;

let calls: Call[] = [];
let fetchMock: jest.Mock<(input: string, init: RequestInit) => Promise<Response>>;
const realFetch = global.fetch;

function json(status: number, body: unknown, extra: Record<string, string> = {}, statusText = ""): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json", ...extra },
  });
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

/**
 * Install a fetch mock; the refresh route always answers with token-2.
 * @param handler - answers every other request
 * @returns nothing
 */
function mockFetch(handler: Handler): void {
  let n = 0;
  fetchMock = jest.fn(async (input: string, init: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: String(init.method),
      headers: { ...(init.headers as Record<string, string>) },
    });
    if (url.endsWith("/api/auth/cli/refresh")) {
      return json(200, { accessToken: "token-2", expiresIn: 3600 });
    }

    return handler(url, init, n++);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
}

function sent(method: string, path: string): Call[] {
  return calls.filter((c) => c.method === method && c.url === `https://api.test${path}`);
}

async function rejection(p: Promise<unknown>): Promise<ApiClientError> {
  try {
    await p;
  } catch (error) {
    return error as ApiClientError;
  }

  throw new Error("expected the call to reject");
}

beforeEach(() => {
  stored = initialCreds();
  calls = [];
  jest.useFakeTimers();
});

afterEach(() => {
  global.fetch = realFetch;
  jest.useRealTimers();
});

describe("apiRequest retry policy (#125)", () => {
  it("[125.1] sends a POST that times out only once and reports the timeout", async () => {
    mockFetch(async () => {
      throw abortError();
    });

    const err = await rejection(api.post("/api/services", { name: "orders" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(408);
    expect(err.message).toBe("Request timeout");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[125.2] sends a POST that gets a 5xx response only once and reports the server error", async () => {
    mockFetch(async () => json(503, { message: "Service unavailable" }));

    const err = await rejection(api.post("/api/services", { name: "orders" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe("Service unavailable");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[125.3] sends a PATCH that times out only once and reports the timeout", async () => {
    mockFetch(async () => {
      throw abortError();
    });

    const err = await rejection(api.patch("/api/services/svc-1", { name: "orders-v2" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(408);
    expect(err.message).toBe("Request timeout");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[125.4] sends a PATCH that gets a 5xx response only once and reports the server error", async () => {
    mockFetch(async () => json(500, { message: "Internal error" }));

    const err = await rejection(api.patch("/api/services/svc-1", { name: "orders-v2" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(500);
    expect(err.message).toBe("Internal error");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[125.5] retries a GET that times out up to the retry limit", async () => {
    mockFetch(async () => {
      throw abortError();
    });

    const p = rejection(api.get("/api/services"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(408);
    expect(err.message).toBe("Request timeout");
  });

  it("[125.6] retries a GET that gets a 5xx response up to the retry limit", async () => {
    mockFetch(async () => json(502, { message: "Bad gateway" }));

    const p = rejection(api.get("/api/services"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(502);
    expect(err.message).toBe("Bad gateway");
  });

  it("[125.7] retries a POST after a 429 response", async () => {
    mockFetch(async (_url, _init, n) =>
      n === 0 ? json(429, { message: "Too many requests" }, { "retry-after": "1" }) : json(201, { id: "svc-1" })
    );

    const p = api.post<{ id: string }>("/api/services", { name: "orders" });
    await jest.advanceTimersByTimeAsync(1000);
    const result = await p;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.id).toBe("svc-1");
  });

  it("[125.8] retries a POST once after a 401 response and a token refresh", async () => {
    mockFetch(async (_url, _init, n) => (n === 0 ? json(401, { message: "Unauthorized" }) : json(201, { id: "svc-1" })));

    const result = await api.post<{ id: string }>("/api/services", { name: "orders" });

    const posts = sent("POST", "/api/services");
    expect(posts).toHaveLength(2);
    expect(posts[0].headers.Authorization).toBe("Bearer token-1");
    expect(posts[1].headers.Authorization).toBe("Bearer token-2");
    expect(result.id).toBe("svc-1");
  });

  it("[125.9] creates no second repository when the create-repo POST times out", async () => {
    mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(abortError()));
        })
    );

    const p = rejection(githubApi.createRepo("conn-1", "orders"));
    await jest.advanceTimersByTimeAsync(30_001);
    // Leave room for retries so a regression shows up as a count, not a hang.
    await jest.advanceTimersByTimeAsync(120_000);
    const err = await p;

    expect(sent("POST", "/api/github/repos")).toHaveLength(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(408);
    expect(err.message).toBe("Request timeout");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[125.10] sends a POST once when the 5xx response body is JSON null", async () => {
    mockFetch(async () => json(503, null));

    const err = await rejection(api.post("/api/services", { name: "orders" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe("Server error");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[125.11] retries a DELETE that times out up to the retry limit", async () => {
    mockFetch(async () => {
      throw abortError();
    });

    const p = rejection(api.delete("/api/services/svc-1"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(408);
    expect(err.message).toBe("Request timeout");
  });
});

describe("apiRequest retry policy (#320)", () => {
  it("[320.1] sends a POST that fails with a network error only once and reports the network error", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });

    const err = await rejection(api.post("/api/services", { name: "orders" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(0);
    expect(err.message).toBe("fetch failed");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[320.2] sends a PATCH that fails with a network error only once and reports the network error", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });

    const err = await rejection(api.patch("/api/services/svc-1", { name: "orders-v2" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(0);
    expect(err.message).toBe("fetch failed");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[320.3] retries a GET that fails with a network error up to the retry limit", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });

    const p = rejection(api.get("/api/services"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(0);
    expect(err.message).toBe("fetch failed");
  });

  it("[320.4] sends a POST once when the 5xx response has an object-valued message", async () => {
    mockFetch(async () => json(503, { message: { code: "E1" } }));

    const p = rejection(api.post("/api/services", { name: "orders" }));
    // Leave room for retries so a regression shows up as a count, not a hang.
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe("Server error");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[320.5] sends a POST once when the 5xx message object cannot convert to a string", async () => {
    mockFetch(async () => json(500, { message: { toString: 1 } }));

    const p = rejection(api.post("/api/services", { name: "orders" }));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(500);
    expect(err.message).toBe("Server error");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("[320.6] reports \"Server error\" for a 5xx response whose message is not a string", async () => {
    mockFetch(async () => json(502, { message: ["a", "b"] }));

    const p = rejection(api.get("/api/services"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(502);
    expect(err.message).toBe("Server error");
  });

  it("[320.7] creates no second repository when the create-repo POST fails with a connection reset", async () => {
    mockFetch(async () => {
      throw new TypeError("read ECONNRESET");
    });

    const p = rejection(githubApi.createRepo("conn-1", "orders"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(sent("POST", "/api/github/repos")).toHaveLength(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(0);
    expect(err.message).toBe("read ECONNRESET");
  });

  it("[320.8] reports the string error field when the 5xx message is not a string", async () => {
    mockFetch(async () => json(503, { message: { code: "E1" }, error: "Upstream down" }));

    const p = rejection(api.post("/api/services", { name: "orders" }));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe("Upstream down");
  });
  it("[320.9] reports the string message before the string error field in a 5xx response", async () => {
    mockFetch(async () =>
      json(503, { message: "Service unavailable", error: "Upstream down" })
    );

    const p = rejection(api.post("/api/services", { name: "orders" }));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe("Service unavailable");
  });

  it("[320.10] reports \"Server error\" when the 5xx message is not a string and the error field is empty", async () => {
    mockFetch(async () => json(503, { message: { code: "E1" }, error: "" }));

    const p = rejection(api.post("/api/services", { name: "orders" }));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe("Server error");
  });

  it("[320.11] retries a DELETE that fails with a network error up to the retry limit", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });

    const p = rejection(api.delete("/api/services/svc-1"));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(0);
    expect(err.message).toBe("fetch failed");
  });

  it("[320.12] sends a POST once when the 4xx message object cannot convert to a string", async () => {
    mockFetch(async () => json(400, { message: { toString: 1 } }));

    const p = rejection(api.post("/api/services", { name: "orders" }));
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await p;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe("Request failed");
  });
});
