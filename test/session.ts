import { exports } from "cloudflare:workers";

export const ORIGIN = "https://example.com";
export const PASSWORD = "correct horse";

export function request(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(ORIGIN + path, init));
}

export function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return request(path, {
    method: "POST",
    body: JSON.stringify(body),
    // A new address each time keeps the rate limit out of the other tests.
    headers: { Origin: ORIGIN, "CF-Connecting-IP": crypto.randomUUID(), ...headers },
  });
}

export async function readToken(response: Response) {
  const { token } = await response.json<{ token: string }>();
  return token;
}

export async function createSession() {
  const response = await post("/api/session", { password: PASSWORD });
  const cookie = response.headers.get("Set-Cookie")?.split(";")[0] ?? "";
  const id = cookie.slice("session=".length).split(".")[0] ?? "";
  return { cookie, id, token: await readToken(response) };
}

export function deleteSession(cookie: string, headers: Record<string, string>) {
  return request("/api/session", { method: "DELETE", headers: { Cookie: cookie, ...headers } });
}
