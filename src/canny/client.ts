// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const routes = {
  listBoards: "/v1/boards/list",
  getBoard: "/v1/boards/retrieve",
  listPosts: "/v1/posts/list",
  getPost: "/v1/posts/retrieve",
  listComments: "/v2/comments/list",
  listVotes: "/v2/votes/list",
  listTags: "/v1/tags/list",
  listCategories: "/v1/categories/list",
  listUsers: "/v2/users/list",
  getUser: "/v1/users/retrieve",
  listCompanies: "/v2/companies/list",
  listChangelog: "/v1/entries/list",
  createPost: "/v1/posts/create",
  updatePost: "/v1/posts/update",
  changePostStatus: "/v1/posts/change_status",
  createComment: "/v1/comments/create",
  addPostTag: "/v1/posts/add_tag",
  removePostTag: "/v1/posts/remove_tag",
} as const;

export type CannyOperation = keyof typeof routes;

export class CannyError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfter?: number
  ) {
    super(message);
    this.name = "CannyError";
  }
}

/** Fixed API routes keep the workspace key out of caller-controlled URLs. */
export class CannyClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchCanny: typeof fetch = fetch
  ) {
    if (!apiKey.trim()) throw new Error("CANNY_API_KEY is required.");
  }

  async request(operation: CannyOperation, parameters: Record<string, unknown> = {}): Promise<unknown> {
    const path = routes[operation];
    if (!Object.hasOwn(routes, operation)) throw new CannyError("Unsupported Canny operation.");
    let response: Response;
    let text: string;
    try {
      // Workers fetch must be called without a class receiver. Never retry writes.
      const fetchCanny = this.fetchCanny;
      response = await fetchCanny(`https://canny.io/api${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ ...parameters, apiKey: this.apiKey }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      text = await response.text();
    } catch {
      throw new CannyError("Canny could not be reached. The outcome may be unknown; read the current state before repeating a write.");
    }
    const rawRetryAfter = response.headers.get("Retry-After");
    const retryAfter = rawRetryAfter && /^\d+$/.test(rawRetryAfter) ? Number(rawRetryAfter) : undefined;
    // Upstream errors can echo submitted content or credentials; return fixed messages.
    if (!response.ok) {
      const message =
        response.status === 429
          ? "Canny rate limit exceeded. Wait before retrying."
          : response.status === 401 || response.status === 403
            ? "Canny rejected API access. Check the workspace API key and plan permissions."
            : response.status >= 500
              ? "Canny is temporarily unavailable. Read the current state before repeating a write."
              : response.status >= 300 && response.status < 400
                ? "Canny returned an unexpected API redirect."
                : "Canny rejected the request. Check the supplied IDs, fields and workspace permissions.";
      throw new CannyError(message, response.status, retryAfter);
    }
    if (text.trim() === "success") return { success: true };
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new CannyError("Canny returned an unexpected response. Read the current state before repeating a write.", response.status);
    }
    if (payload && typeof payload === "object" && "error" in payload) throw new CannyError("Canny rejected the request. Check the supplied IDs, fields and workspace permissions.", response.status);
    if (payload === "success") return { success: true };
    // Do not expose the server credential even if an upstream response echoes it.
    return JSON.parse(JSON.stringify(payload, (_key, value: unknown) => (typeof value === "string" ? value.split(this.apiKey).join("[redacted]") : value))) as unknown;
  }
}
