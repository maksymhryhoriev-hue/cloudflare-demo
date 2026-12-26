import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { createSession, request } from "./session";

it("answers on /api/health", async () => {
  const response = await exports.default.fetch("https://example.com/api/health");

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

it("returns 404 for an unknown path, but tells nothing about the API without a session", async () => {
  const { cookie, token } = await createSession();
  const headers = { Cookie: cookie, Authorization: `Bearer ${token}` };

  expect((await request("/api/unknown", { headers })).status).toBe(404);
  expect((await request("/api/unknown")).status).toBe(401);
  expect((await request("/unknown")).status).toBe(404);
});
