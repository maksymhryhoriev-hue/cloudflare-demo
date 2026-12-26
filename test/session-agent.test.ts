import {
  abortAllDurableObjects,
  evictDurableObject,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, expect, it, vi } from "vitest";
import { LOGIN_BLOCK_MS, MAX_JSON_BYTES, MAX_LOGIN_ATTEMPTS, SESSION_TTL_MS, TOKEN_TTL_MS } from "../src/server/config";
import { createSession, deleteSession, ORIGIN, PASSWORD, post, readToken, request } from "./session";

const DAY_MS = 24 * 60 * 60 * 1000;
const DESTROY_WAIT_MS = 5_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function login(cookie: string, password: string) {
  return post("/api/login", { password }, { Cookie: cookie });
}

function history(cookie: string, token?: string) {
  const headers = new Headers({ Cookie: cookie });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return request("/api/chat/get-messages", { headers });
}

function connect(cookie: string, query = "", origin = ORIGIN) {
  return request(`/api/chat${query}`, { headers: { Cookie: cookie, Origin: origin, Upgrade: "websocket" } });
}

async function openSocket(cookie: string, token: string) {
  const socket = (await connect(cookie, `?token=${token}`)).webSocket;
  if (!socket) throw new Error("No WebSocket in the response");
  socket.accept();
  return socket;
}

async function saveMessage(sessionId: string, text: string) {
  await runInDurableObject(env.SessionAgent.getByName(sessionId), (agent) =>
    agent.persistMessages([{ id: text, role: "user", parts: [{ type: "text", text }] }]),
  );
}

function runAlarm(sessionId: string) {
  return runDurableObjectAlarm(env.SessionAgent.getByName(sessionId));
}

/** Runs the due timers and returns what a new object then finds in the storage. */
async function runAlarmAndReadStorage(sessionId: string) {
  await runAlarm(sessionId);
  // destroy() resets the object only half a second later, and until then the object cannot be used.
  await abortAllDurableObjects();

  const agent = await getAgentByName(env.SessionAgent, sessionId);
  return runInDurableObject(agent, (started) => [
    ...started.sql`SELECT id FROM meta`,
    ...started.messages,
  ]);
}

function skipTime(ms: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

it("creates separate sessions, each with its own history", async () => {
  const first = await createSession();
  const second = await createSession();
  await saveMessage(first.id, "from the first session");

  expect(await (await history(first.cookie, first.token)).json()).toMatchObject([{ id: "from the first session" }]);
  expect(await (await history(second.cookie, second.token)).json()).toEqual([]);
});

it("keeps the first tab logged in after a login in the second one", async () => {
  const { cookie, token } = await createSession();

  const response = await login(cookie, PASSWORD);
  expect(response.status).toBe(200);
  expect(response.headers.get("Set-Cookie")).toContain(`${cookie}; Path=/; Max-Age=604800`);

  const secondToken = await readToken(response);
  expect(secondToken).not.toBe(token);
  expect((await history(cookie, token)).status).toBe(200);
  expect((await history(cookie, secondToken)).status).toBe(200);
});

it("stores neither the password nor the tokens", async () => {
  const { id, token } = await createSession();

  const stored = await runInDurableObject(env.SessionAgent.getByName(id), (agent) =>
    JSON.stringify([agent.sql`SELECT * FROM meta`, agent.sql`SELECT * FROM tokens`]),
  );
  expect(stored).not.toContain(PASSWORD);
  expect(stored).not.toContain(token);
});

it.each([{}, { password: "short" }, { password: "x".repeat(129) }, { password: 12345678 }])(
  "refuses to create a session with a bad password",
  async (body) => {
    expect((await post("/api/session", body)).status).toBe(400);
  },
);

it("refuses a JSON body that is too large, even with a valid password", async () => {
  const { cookie } = await createSession();
  const body = { password: PASSWORD, padding: "x".repeat(MAX_JSON_BYTES) };

  expect((await post("/api/session", body)).status).toBe(400);
  expect((await post("/api/login", body, { Cookie: cookie })).status).toBe(400);
});

it("refuses a wrong password and allows the right one after it", async () => {
  const { cookie } = await createSession();

  expect((await login(cookie, "wrong password")).status).toBe(401);
  expect((await login(cookie, PASSWORD)).status).toBe(200);
});

it("blocks login after 5 wrong passwords, without hashing, and unblocks it in 15 minutes", async () => {
  const { cookie, token } = await createSession();
  for (let attempt = 0; attempt < MAX_LOGIN_ATTEMPTS; attempt++) {
    expect((await login(cookie, "wrong password")).status).toBe(401);
  }

  const hashing = vi.spyOn(crypto.subtle, "deriveBits");
  expect((await login(cookie, PASSWORD)).status).toBe(429);
  expect(hashing).not.toHaveBeenCalled();
  // An attacker must not be able to log the owner out.
  expect((await history(cookie, token)).status).toBe(200);

  skipTime(LOGIN_BLOCK_MS + 1);
  expect((await login(cookie, "wrong password")).status).toBe(401);
  expect((await login(cookie, PASSWORD)).status).toBe(200);
  expect(hashing).toHaveBeenCalledTimes(2);
});

it("does not let parallel logins get around the block", async () => {
  const { id } = await createSession();

  // Called inside the object: over HTTP the local runtime happens to finish one login before the next.
  const statuses = await runInDurableObject(env.SessionAgent.getByName(id), async (agent) => {
    const results = await Promise.all(Array.from({ length: 12 }, () => agent.login("wrong password")));
    return results.map(({ status }) => status);
  });

  expect(statuses.filter((status) => status === "wrong_password")).toHaveLength(MAX_LOGIN_ATTEMPTS);
  expect(statuses.filter((status) => status === "blocked")).toHaveLength(12 - MAX_LOGIN_ATTEMPTS);
});

it("refuses history and chat without a valid token of this session", async () => {
  const { cookie } = await createSession();
  const other = await createSession();

  expect((await history(cookie)).status).toBe(401);
  expect((await history(cookie, other.token)).status).toBe(401);
  expect((await connect(cookie)).status).toBe(401);
  expect((await connect(cookie, `?token=${other.token}`)).status).toBe(401);
});

it("refuses an expired token", async () => {
  const { cookie, token } = await createSession();

  skipTime(TOKEN_TTL_MS + 1);

  expect((await history(cookie, token)).status).toBe(401);
  expect((await connect(cookie, `?token=${token}`)).status).toBe(401);
});

it("refuses a foreign or missing Origin", async () => {
  const { cookie, token } = await createSession();
  const foreign = { Origin: "https://evil.example" };

  expect((await post("/api/session", { password: PASSWORD }, foreign)).status).toBe(403);
  expect((await post("/api/login", { password: PASSWORD }, { Cookie: cookie, ...foreign })).status).toBe(403);
  expect((await connect(cookie, `?token=${token}`, foreign.Origin)).status).toBe(403);
  expect((await request("/api/session", { method: "POST" })).status).toBe(403);
});

it("refuses a missing or forged cookie and creates no object", async () => {
  const before = await listDurableObjectIds(env.SessionAgent);
  const forged = `session=${crypto.randomUUID()}.${"A".repeat(43)}`;

  for (const cookie of ["", forged]) {
    expect((await login(cookie, PASSWORD)).status).toBe(401);
    expect((await history(cookie, "token")).status).toBe(401);
    expect((await connect(cookie, "?token=token")).status).toBe(401);
  }
  expect(await listDurableObjectIds(env.SessionAgent)).toHaveLength(before.length);
});

it("answers that there is no session when the object has no password", async () => {
  const { cookie, id, token } = await createSession();
  await runInDurableObject(env.SessionAgent.getByName(id), (agent) => void agent.sql`DELETE FROM meta`);

  expect((await login(cookie, PASSWORD)).status).toBe(401);
  expect((await history(cookie, token)).status).toBe(401);
});

it("limits session creation and login together by IP", async () => {
  const { cookie } = await createSession();
  const from = (ip: string) => ({ "CF-Connecting-IP": ip });

  // Invalid bodies: the limit must apply before any other work.
  for (let i = 0; i < 10; i++) {
    expect((await post("/api/session", {}, from("192.0.2.1"))).status).toBe(400);
  }
  expect((await post("/api/session", {}, from("192.0.2.1"))).status).toBe(429);
  expect((await post("/api/login", {}, { Cookie: cookie, ...from("192.0.2.1") })).status).toBe(429);
  expect((await post("/api/session", {}, from("192.0.2.2"))).status).toBe(400);
});

it("opens the chat without sending the session ID or storing the token", async () => {
  const { id, cookie, token } = await createSession();

  const upgrade = await connect(cookie, `?token=${token}`);
  expect(upgrade.status).toBe(101);
  expect(JSON.stringify([...upgrade.headers])).not.toContain(id);

  const socket = upgrade.webSocket;
  if (!socket) throw new Error("No WebSocket in the response");
  const frames: string[] = [];
  // The agent sends its identity before the MCP frame, so after that frame nothing is missed.
  const connected = new Promise<void>((resolve) => {
    socket.addEventListener("message", ({ data }) => {
      frames.push(String(data));
      if (String(data).includes("cf_agent_mcp_servers")) resolve();
    });
  });
  socket.accept();
  await connected;

  const storedUrls = await runInDurableObject(env.SessionAgent.getByName(id), (agent) =>
    [...agent.getConnections()].map((connection) => connection.uri),
  );
  socket.close();

  expect(frames.join()).not.toContain(id);
  expect(storedUrls).toEqual([`${ORIGIN}/api/chat`]);
});

it("does not let the WebSocket client call the methods meant for the Worker", async () => {
  const { cookie, token } = await createSession();
  const socket = (await connect(cookie, `?token=${token}`)).webSocket;
  if (!socket) throw new Error("No WebSocket in the response");

  const answer = new Promise<string>((resolve) => {
    socket.addEventListener("message", ({ data }) => {
      if (String(data).includes('"rpc"')) resolve(String(data));
    });
  });
  socket.accept();
  socket.send(JSON.stringify({ type: "rpc", id: "1", method: "checkToken", args: [token] }));

  expect(JSON.parse(await answer)).toMatchObject({ id: "1", success: false });
  socket.close();
});

it("deletes the session: access ends at once, the object is erased right after", async () => {
  const { cookie, id, token } = await createSession();
  await saveMessage(id, "a private message");
  await env.SessionAgent.getByName(id).reserveMessage({ requestId: "message" }, "message");
  const socket = await openSocket(cookie, token);
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve));

  const response = await deleteSession(cookie, { Origin: ORIGIN, Authorization: `Bearer ${token}` });
  expect(response.status).toBe(204);
  expect(response.headers.get("Set-Cookie")).toContain("session=; Path=/; Max-Age=0");
  expect((await closed).reason).toBe("Session deleted");

  const rows = await runInDurableObject(env.SessionAgent.getByName(id), (agent) => [
    ...agent.sql`SELECT id FROM meta`,
    ...agent.sql`SELECT hash FROM tokens`,
    ...agent.sql`SELECT request_id FROM counted_messages`,
  ]);
  expect(rows).toEqual([]);
  expect((await history(cookie, token)).status).toBe(401);
  expect((await connect(cookie, `?token=${token}`)).status).toBe(401);
  expect((await login(cookie, PASSWORD)).status).toBe(401);
  expect((await deleteSession(cookie, { Origin: ORIGIN, Authorization: `Bearer ${token}` })).status).toBe(401);

  skipTime(DESTROY_WAIT_MS);
  expect(await runAlarmAndReadStorage(id)).toEqual([]);
});

it("refuses deletion without a token or from a foreign Origin", async () => {
  const { cookie, token } = await createSession();
  const authorization = { Authorization: `Bearer ${token}` };

  expect((await deleteSession("", { Origin: ORIGIN, ...authorization })).status).toBe(401);
  expect((await deleteSession(cookie, { Origin: ORIGIN })).status).toBe(401);
  expect((await deleteSession(cookie, authorization)).status).toBe(403);
  expect((await deleteSession(cookie, { Origin: "https://evil.example", ...authorization })).status).toBe(403);
  expect((await history(cookie, token)).status).toBe(200);
});

it("does not log in to a session that is deleted during the hashing", async () => {
  const { id } = await createSession();

  const result = await runInDurableObject(env.SessionAgent.getByName(id), async (agent) => {
    const deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "deriveBits").mockImplementationOnce(async (...args) => {
      await agent.deleteSession();
      return deriveBits(...args);
    });
    return agent.login(PASSWORD);
  });

  expect(result).toEqual({ status: "gone" });
  skipTime(DESTROY_WAIT_MS);
  expect(await runAlarmAndReadStorage(id)).toEqual([]);
});

it("stops a running answer when the session is deleted", async () => {
  const { cookie, id, token } = await createSession();
  // Not a promise: one resolved inside the object would tie the test to the object, which is reset below.
  const signals: (AbortSignal | undefined)[] = [];
  await runInDurableObject(env.SessionAgent.getByName(id), (agent) => {
    vi.spyOn(agent, "onChatMessage").mockImplementation(async (_onFinish, options) => {
      signals.push(options?.abortSignal);
      return new Response(new ReadableStream());
    });
  });
  const socket = await openSocket(cookie, token);
  const messages = [{ id: "1", role: "user", parts: [{ type: "text", text: "Hello" }] }];
  const init = { method: "POST", body: JSON.stringify({ messages }) };
  socket.send(JSON.stringify({ type: "cf_agent_use_chat_request", id: "request-1", init }));
  await vi.waitFor(() => expect(signals.map((signal) => signal?.aborted)).toEqual([false]));

  await deleteSession(cookie, { Origin: ORIGIN, Authorization: `Bearer ${token}` });

  expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  skipTime(DESTROY_WAIT_MS);
  expect(await runAlarmAndReadStorage(id)).toEqual([]);
});

it("erases a session after 7 days without activity", async () => {
  const { id } = await createSession();
  await saveMessage(id, "an old message");

  skipTime(SESSION_TTL_MS + 1);

  expect(await runAlarmAndReadStorage(id)).toEqual([]);
});

it("keeps a session that was active in the last 7 days", async () => {
  const { cookie, id } = await createSession();

  skipTime(6 * DAY_MS);
  expect((await login(cookie, PASSWORD)).status).toBe(200);
  skipTime(2 * DAY_MS);
  expect(await runAlarm(id)).toBe(true);

  expect((await login(cookie, PASSWORD)).status).toBe(200);
});

it("has one inactivity timer after restarts, logins and its own runs", async () => {
  const { cookie, id } = await createSession();
  const agent = env.SessionAgent.getByName(id);
  const timers = () => runInDurableObject(agent, (instance) => instance.listSchedules());

  for (let restart = 0; restart < 2; restart++) {
    await evictDurableObject(agent);
    await login(cookie, PASSWORD);
  }
  expect(await timers()).toMatchObject([{ callback: "deleteIfInactive" }]);

  skipTime(DAY_MS);
  await runAlarm(id);
  expect(await timers()).toMatchObject([{ callback: "deleteIfInactive" }]);
});

it("counts requests with a token and chat messages as activity", async () => {
  const { cookie, id, token } = await createSession();
  const lastActivity = () =>
    runInDurableObject(
      env.SessionAgent.getByName(id),
      (agent) => agent.sql<{ last_active_at: number }>`SELECT last_active_at FROM meta`[0]?.last_active_at,
    );

  skipTime(60_000);
  const requestedAt = Date.now();
  await history(cookie, token);
  expect(await lastActivity()).toBeGreaterThanOrEqual(requestedAt);

  skipTime(DAY_MS);
  const messagedAt = Date.now();
  // Refused, there is no resume, but the activity is stored before that.
  await runInDurableObject(env.SessionAgent.getByName(id), (agent) =>
    expect(agent.onChatMessage(undefined, { requestId: "1" })).rejects.toThrow("Upload your resume first."),
  );
  expect(await lastActivity()).toBeGreaterThanOrEqual(messagedAt);
});

it("erases an empty object that a cookie of a deleted session has re-created", async () => {
  const { cookie, id, token } = await createSession();
  await deleteSession(cookie, { Origin: ORIGIN, Authorization: `Bearer ${token}` });
  skipTime(DESTROY_WAIT_MS);
  expect(await runAlarmAndReadStorage(id)).toEqual([]);

  expect((await login(cookie, PASSWORD)).status).toBe(401);
  await saveMessage(id, "a leftover");
  skipTime(DAY_MS);
  expect(await runAlarmAndReadStorage(id)).toEqual([]);
});
