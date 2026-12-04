import { bearerAuthorization } from "@monocle/contracts";

/**
 * A `fetch` that presents the current companion's credential, as the plugin does. Unit and integration tests use it
 * so every route behaves as it would for the authenticated plugin; server.test.ts covers the unauthenticated paths.
 */
export const authorizedFetch = (current: (url: URL) => { readonly authToken: string } | undefined): typeof fetch =>
  ((input: string | URL | Request, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const url = new URL(input instanceof Request ? input.url : input);
    const token = current(url)?.authToken;
    if (token !== undefined && !headers.has("authorization")) headers.set("authorization", bearerAuthorization(token));
    return globalThis.fetch(input, { ...init, headers });
  }) as typeof fetch;
