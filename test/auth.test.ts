import { expect, it } from "vitest";
import { readSessionId, sessionCookie } from "../src/server/auth";

const ID = "3f0c1a52-7d0e-4b7c-9a55-0d6f3c1b2a10";
const OTHER_ID = "3f0c1a52-7d0e-4b7c-9a55-0d6f3c1b2a11";

function requestWith(cookie: string) {
  return new Request("https://example.com/", { headers: { Cookie: cookie } });
}

async function cookiePair(secret = "secret") {
  return (await sessionCookie(ID, secret)).split(";")[0] ?? "";
}

it("issues a protected cookie that lives as long as the session", async () => {
  expect(await sessionCookie(ID, "secret")).toMatch(
    /^session=[0-9a-f-]{36}\.[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Strict$/,
  );
});

it("reads the session ID back, also next to other cookies", async () => {
  expect(await readSessionId(requestWith(`a=1; ${await cookiePair()}; b=2`), "secret")).toBe(ID);
});

it("refuses a cookie with another ID, another key or no signature", async () => {
  const swapped = (await cookiePair()).replace(ID, OTHER_ID);

  expect(await readSessionId(requestWith(swapped), "secret")).toBeUndefined();
  expect(await readSessionId(requestWith(await cookiePair("another secret")), "secret")).toBeUndefined();
  expect(await readSessionId(requestWith(`session=${ID}`), "secret")).toBeUndefined();
  expect(await readSessionId(new Request("https://example.com/"), "secret")).toBeUndefined();
});
