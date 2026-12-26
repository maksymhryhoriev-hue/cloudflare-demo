import { introspectWorkflow, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Models } from "../src/server/ai";
import { APP_NEURONS_PER_DAY, SEARCH_RESERVED_NEURONS } from "../src/server/config";
import { Limits } from "../src/server/limits";
import { SessionAgent } from "../src/server/session-agent";
import type { ErrorResponse, ResultsMessage, ResultsResponse, SearchState } from "../src/shared/api";
import { createSession, deleteSession, ORIGIN, request } from "./session";

type Session = Awaited<ReturnType<typeof createSession>>;

const RESUME = "Jane Example, wrote services in Go";
const RANKING_NEURONS = 30;
const EVALUATION_NEURONS = 17;
const ANSWER = JSON.stringify({
  requirements: [{ text: "Go", importance: "required", match: "yes", evidence: "services in Go" }],
});

const DONE: SearchState = { status: "done", stage: "evaluating", done: 3, total: 3, isRetrying: false, message: "" };
const NOT_IN_TOP = "None of the new ones is in your top 10. Ask about them in the chat.";
const VACANCIES_PER_SEARCH = 20;
const limits = env.Limits.getByName("app");
const askYesNo = vi.fn<Models["askYesNo"]>();
const evaluate = vi.fn<Models["evaluate"]>();
let openIds: number[];
/** Vacancies that Greenhouse has in the list, but not on their own page. */
let closedIds: number[];
let introspector: Awaited<ReturnType<typeof introspectWorkflow>>;

beforeEach(async () => {
  openIds = [1, 2, 3];
  closedIds = [];
  vi.spyOn(SessionAgent.prototype, "models").mockReturnValue({ askYesNo, evaluate });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => greenhouse(String(input)));
  askYesNo.mockReset().mockImplementation(async (_state, _question, items) => rankAll(items, 0.9));
  evaluate.mockReset().mockResolvedValue({ status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS });
  await runInDurableObject(limits, (_, { storage }) => void storage.sql.exec("DELETE FROM reservations"));

  introspector = await introspectWorkflow(env.SearchWorkflow);
  await introspector.modifyAll((modifier) => modifier.disableRetryDelays());
});

afterEach(async () => {
  await introspector.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function greenhouse(url: string): Response {
  const id = Number(url.match(/\/jobs\/(\d+)$/)?.[1]);
  if (id) {
    if (closedIds.includes(id)) return new Response(null, { status: 404 });
    return Response.json({ content: `Description ${id}` });
  }
  const jobs = openIds.map((id) => ({ id, title: `Job ${id}`, absolute_url: `https://example.com/${id}` }));
  return Response.json({ jobs });
}

function rankAll(items: Record<string, string>, probability: number) {
  const value = Object.fromEntries(Object.keys(items).map((id) => [id, probability]));
  return { status: "ok" as const, value, neurons: RANKING_NEURONS };
}

function headers({ cookie, token }: Session) {
  return { Cookie: cookie, Origin: ORIGIN, Authorization: `Bearer ${token}` };
}

async function uploadResume(session: Session) {
  const response = await request("/api/resume", {
    method: "POST",
    body: RESUME,
    headers: { ...headers(session), "Content-Type": "text/plain" },
  });
  expect(response.status).toBe(202);
}

function postSearch(session: Session) {
  return request("/api/search", { method: "POST", headers: headers(session) });
}

function deleteSearch(session: Session) {
  return request("/api/search", { method: "DELETE", headers: headers(session) });
}

async function getResults(session: Session) {
  return (await request("/api/results", { headers: headers(session) })).json<ResultsResponse>();
}

/** Collects the messages with results that the server sends from now on. */
async function openSocket(session: Session) {
  const { webSocket } = await request(`/api/chat?token=${session.token}`, {
    headers: { ...headers(session), Upgrade: "websocket" },
  });
  if (!webSocket) throw new Error("No WebSocket in the response");
  const messages: ResultsMessage[] = [];
  webSocket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.type === "results") messages.push(message);
  });
  webSocket.accept();
  return messages;
}

function describeProgress({ search }: ResultsResponse) {
  if (!search) return "no search";
  const { status, stage, done, total, isRetrying } = search;
  return `${status}, ${stage} ${done}/${total}${isRetrying ? ", busy" : ""}`;
}

function waitForEnd(session: Session) {
  return vi.waitFor(
    async () => {
      const results = await getResults(session);
      expect(results.search?.status).toMatch(/done|stopped/);
      return { ...results, search: results.search };
    },
    { timeout: 10_000, interval: 20 },
  );
}

async function firstSearch() {
  const session = await createSession();
  await uploadResume(session);
  return { session, ...(await waitForEnd(session)) };
}

/** A running search without a Workflow: the test calls the steps itself. */
async function searchWithoutWorkflow() {
  vi.spyOn(SessionAgent.prototype, "runWorkflow").mockResolvedValue("");
  vi.spyOn(SessionAgent.prototype, "getWorkflowStatus").mockResolvedValue({ status: "running" });
  const session = await createSession();
  await uploadResume(session);
  const agent = env.SessionAgent.getByName(session.id);
  return { session, agent, searchId: await readSearchId(session) };
}

function readSearchId({ id }: Session) {
  return runInDurableObject(env.SessionAgent.getByName(id), (_, { storage }) =>
    String(storage.sql.exec("SELECT workflow_id FROM search ORDER BY number DESC LIMIT 1").one().workflow_id),
  );
}

function reservations() {
  return runInDurableObject(limits, (_, { storage }) =>
    storage.sql
      .exec<{ neurons: number; settled: number }>("SELECT neurons, settled FROM reservations ORDER BY rowid")
      .toArray(),
  );
}

async function readError(response: Response) {
  return (await response.json<ErrorResponse>()).error;
}

/** Collects everything that is logged from now on, with its level. */
function collectLogs() {
  const lines: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push([level, ...args].join(" ")));
  }
  return lines;
}

function evaluatedTitles() {
  return evaluate.mock.calls.map(([, input]) => input.match(/Job \d+/)?.[0]);
}

function jobIds(count: number) {
  return Array.from({ length: count }, (_, i) => i + 1);
}

it("searches after the upload and settles the neurons that were spent", async () => {
  const { search, results } = await firstSearch();

  expect(search).toEqual(DONE);
  expect(results.map(({ id, score }) => [id, score])).toEqual([
    [1, 100],
    [2, 100],
    [3, 100],
  ]);
  await vi.waitFor(async () =>
    expect(await reservations()).toEqual([{ neurons: RANKING_NEURONS + 3 * EVALUATION_NEURONS, settled: 1 }]),
  );
});

it("sends every stage to all connections", async () => {
  const session = await createSession();
  const received = [await openSocket(session), await openSocket(session)];
  // The list comes only after the clients have seen that it is loading.
  vi.mocked(fetch).mockImplementationOnce(async (input) => {
    await vi.waitFor(() => expect(received[0]?.at(-1)?.search?.stage).toBe("loading"));
    return greenhouse(String(input));
  });

  await uploadResume(session);

  for (const messages of received) {
    await vi.waitFor(() => expect(messages.at(-1)?.search?.status).toBe("done"), { timeout: 10_000 });
    expect(messages.map(describeProgress)).toEqual([
      "no search",
      "running, loading 0/0",
      "running, ranking 0/3",
      "running, ranking 3/3",
      "running, evaluating 0/3",
      "running, evaluating 1/3",
      "running, evaluating 2/3",
      "running, evaluating 3/3",
      "done, evaluating 3/3",
    ]);
    expect(messages.map(({ results }) => results.length)).toEqual([0, 0, 0, 0, 0, 1, 2, 3, 3]);
  }
});

it("sends the current state to a new connection only, with nothing more than the results have", async () => {
  const { session, agent, searchId } = await searchWithoutWorkflow();
  const first = await openSocket(session);
  await agent.loadVacancies(searchId);
  await vi.waitFor(() => expect(first).toHaveLength(2));

  const second = await openSocket(session);

  await vi.waitFor(() => expect(second).toHaveLength(1));
  expect(describeProgress(second[0]!)).toBe("running, ranking 0/3");
  expect(second).toEqual([{ type: "results", ...(await getResults(session)) }]);
  expect(first).toHaveLength(2);
});

it("tells a client that connected during a failed start that nothing is running", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const session = await createSession();
  let messages: ResultsMessage[] = [];
  vi.spyOn(SessionAgent.prototype, "runWorkflow").mockImplementation(async () => {
    messages = await openSocket(session);
    throw new Error("It is down");
  });

  await uploadResume(session);

  await vi.waitFor(() => expect(messages.map(describeProgress)).toEqual(["running, loading 0/0", "no search"]));
});

it.each([
  ["", 1],
  // A wish needs a new ranking of all vacancies that are not evaluated.
  ["I want Go", 2],
])("counts only the vacancies of the current search, with the wish '%s'", async (wish, total) => {
  openIds = jobIds(VACANCIES_PER_SEARCH + 1);
  const { session, agent, searchId } = await searchWithoutWorkflow();
  const progress = async () => describeProgress(await getResults(session));
  await agent.loadVacancies(searchId);
  await agent.rankVacancies(searchId, 0);
  for (const id of await agent.pickVacancies(searchId)) await agent.evaluateVacancy(searchId, id);
  await agent.onWorkflowComplete("SearchWorkflow", searchId);
  expect(await progress()).toBe("done, evaluating 20/20");

  openIds.push(100);
  await agent.startSearch(wish);
  const secondId = await readSearchId(session);
  expect(await progress()).toBe("running, loading 0/0");
  await agent.loadVacancies(secondId);
  expect(await progress()).toBe(`running, ranking 0/${total}`);
  await agent.rankVacancies(secondId, 0);
  expect(await progress()).toBe(`running, ranking ${total}/${total}`);
  await agent.pickVacancies(secondId);
  expect(await progress()).toBe("running, evaluating 0/2");
});

it("keeps private texts out of the Workflow history", async () => {
  const { session } = await firstSearch();

  const instance = await env.SearchWorkflow.get(await readSearchId(session));
  const history = JSON.stringify(await instance.status());

  expect(history).toContain("ok");
  expect(history).not.toMatch(/Jane|services|Job \d|requirements/);
});

it("takes the next vacancies in the second search and ranks only the new ones", async () => {
  openIds = jobIds(VACANCIES_PER_SEARCH + 2);
  const { session, search } = await firstSearch();
  expect(search?.total).toBe(VACANCIES_PER_SEARCH);

  askYesNo.mockClear();
  evaluate.mockClear();
  openIds = [...openIds.slice(1), 100];
  expect((await postSearch(session)).status).toBe(202);
  const second = await waitForEnd(session);

  expect(askYesNo.mock.calls.map(([, , items]) => Object.keys(items))).toEqual([["100"]]);
  expect(evaluatedTitles().sort()).toEqual(["Job 100", "Job 21", "Job 22"]);
  // All scores are equal, so the older vacancies keep the page.
  expect(second.search).toEqual({ ...DONE, message: NOT_IN_TOP });
  // Closed since the first search.
  expect(second.results.map(({ id }) => id)).not.toContain(1);
});

it("counts a failed or closed vacancy as done and tries it again in the next search", async () => {
  closedIds = [2];
  evaluate.mockImplementation(async (_instructions, input) =>
    input.includes("Job 3")
      ? { status: "ok", value: "not JSON", neurons: EVALUATION_NEURONS }
      : { status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS },
  );
  const { session, search, results } = await firstSearch();
  expect(search).toMatchObject({ status: "done", done: 3, total: 3, message: expect.stringMatching(/^2 of 3/) });
  expect(results.map(({ id }) => id)).toEqual([1]);

  closedIds = [];
  evaluate.mockClear().mockResolvedValue({ status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS });
  await postSearch(session);

  const second = await waitForEnd(session);
  expect(second.results.map(({ id }) => id)).toEqual([1, 2, 3]);
  expect(second.search?.message).toBe("");
  expect(evaluatedTitles().sort()).toEqual(["Job 2", "Job 3"]);
});

it.each([
  [0.9, 1, `Few new vacancies match your wish: 1. ${NOT_IN_TOP}`],
  [0.1, 0, "No new vacancies match your wish."],
])("ranks again for a wish, with probability %d of the last vacancy", async (probability, total, message) => {
  openIds = jobIds(VACANCIES_PER_SEARCH + 1);
  const { session } = await firstSearch();
  askYesNo.mockClear().mockImplementation(async (_state, _question, items) => rankAll(items, probability));

  expect(await env.SessionAgent.getByName(session.id).startSearch("I want Go")).toBe("started");

  expect((await waitForEnd(session)).search).toEqual({ ...DONE, done: total, total, message });
  expect(askYesNo).toHaveBeenCalledOnce();
  expect(askYesNo.mock.calls[0]?.[0]).toContain("I want Go");
  // The evaluated vacancies are not ranked again.
  expect(Object.keys(askYesNo.mock.calls[0]?.[2] ?? {})).toEqual([String(VACANCIES_PER_SEARCH + 1)]);
});

it("retries a step when the model is busy, and tells about it until the step succeeds", async () => {
  openIds = [1];
  askYesNo.mockResolvedValueOnce({ status: "busy" });
  evaluate.mockResolvedValueOnce({ status: "busy" });
  const session = await createSession();
  const messages = await openSocket(session);

  await uploadResume(session);
  await vi.waitFor(() => expect(messages.at(-1)?.search?.status).toBe("done"), { timeout: 10_000 });

  expect(messages.map(describeProgress).slice(-7)).toEqual([
    "running, ranking 0/1",
    "running, ranking 0/1, busy",
    "running, ranking 1/1",
    "running, evaluating 0/1",
    "running, evaluating 0/1, busy",
    "running, evaluating 1/1",
    "done, evaluating 1/1",
  ]);
  expect(askYesNo).toHaveBeenCalledTimes(2);
  expect(evaluate).toHaveBeenCalledTimes(2);
});

it("does not mark a search as busy after its end", async () => {
  const { session, agent, searchId } = await searchWithoutWorkflow();
  await agent.loadVacancies(searchId);

  await runInDurableObject(agent, async (instance) => {
    askYesNo.mockImplementationOnce(async () => {
      await instance.onWorkflowError("SearchWorkflow", searchId);
      return { status: "busy" };
    });
    await expect(instance.rankVacancies(searchId, 0)).rejects.toThrow("busy");
  });

  expect(describeProgress(await getResults(session))).toBe("stopped, ranking 0/3");
});

it("goes on when the retries of a batch and of an evaluation run out", async () => {
  openIds = jobIds(65);
  // The second batch has only the last vacancy.
  askYesNo.mockImplementation(async (_state, _question, items) =>
    "65" in items ? { status: "busy" } : rankAll(items, 0.9),
  );
  evaluate.mockImplementation(async (_instructions, input) => {
    if (input.includes("Job 7\n")) throw new Error("Workers AI call failed");
    return { status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS };
  });
  const { session, search } = await firstSearch();
  expect(search).toMatchObject({ status: "done", done: 20, message: expect.stringMatching(/^1 of 20/) });

  askYesNo.mockClear().mockImplementation(async (_state, _question, items) => rankAll(items, 0.9));
  await postSearch(session);
  await waitForEnd(session);
  expect(askYesNo.mock.calls.map(([, , items]) => Object.keys(items))).toEqual([["65"]]);
});

it("stops with a message when the vacancy list is unavailable", async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 500 }));

  const { search } = await firstSearch();

  expect(search).toMatchObject({
    status: "stopped",
    stage: "loading",
    message: expect.stringContaining("vacancy list is unavailable"),
  });
  expect(askYesNo).not.toHaveBeenCalled();
  await vi.waitFor(async () => expect(await reservations()).toEqual([{ neurons: 0, settled: 1 }]));
});

it("stops with a message when nothing could be ranked", async () => {
  askYesNo.mockResolvedValue({ status: "busy" });

  const { search } = await firstSearch();

  expect(search).toEqual({
    status: "stopped",
    stage: "ranking",
    done: 0,
    total: 3,
    isRetrying: false,
    message: expect.stringContaining("no vacancy was checked"),
  });
  expect(evaluate).not.toHaveBeenCalled();
});

it("stops when the daily quota is used up, without new model calls", async () => {
  openIds = jobIds(20);
  evaluate.mockResolvedValueOnce({ status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS });
  evaluate.mockResolvedValue({ status: "quota" });

  const { session, search } = await firstSearch();

  expect(search).toMatchObject({ status: "stopped", total: 20, message: expect.stringContaining("daily AI limit") });
  await vi.waitFor(async () =>
    expect(await reservations()).toEqual([{ neurons: RANKING_NEURONS + EVALUATION_NEURONS, settled: 1 }]),
  );
  // The first five run in parallel.
  expect(evaluate.mock.calls.length).toBeLessThanOrEqual(6);
  expect((await getResults(session)).results).toHaveLength(1);
});

it("stops a search for the user, keeps its results and settles only what was spent", async () => {
  openIds = jobIds(VACANCIES_PER_SEARCH);
  let isReleased = false;
  evaluate.mockImplementation(async () => {
    while (!isReleased) await scheduler.wait(1);
    return { status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS };
  });
  const session = await createSession();
  const messages = await openSocket(session);
  await uploadResume(session);
  // Five evaluations run in parallel.
  await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(5), { timeout: 10_000 });

  expect((await deleteSearch(session)).status).toBe(204);
  await vi.waitFor(() => expect(messages.at(-1)?.search).toMatchObject({ status: "stopped" }));
  isReleased = true;

  const spent = RANKING_NEURONS + 5 * EVALUATION_NEURONS;
  await vi.waitFor(async () => expect(await reservations()).toEqual([{ neurons: spent, settled: 1 }]), { timeout: 10_000 });
  expect(evaluate).toHaveBeenCalledTimes(5);
  const { search, results } = await getResults(session);
  expect(search).toMatchObject({ status: "stopped", message: expect.stringContaining("You stopped the search") });
  expect(results).toHaveLength(5);
  expect((await postSearch(session)).status).toBe(202);
  await waitForEnd(session);
});

it("changes nothing when there is no search to stop", async () => {
  const { session, search } = await firstSearch();

  expect((await deleteSearch(session)).status).toBe(204);

  expect((await getResults(session)).search).toEqual(search);
});

it("does not pay twice for a repeated step", async () => {
  const { agent, searchId } = await searchWithoutWorkflow();
  await agent.loadVacancies(searchId);

  expect(await agent.rankVacancies(searchId, 0)).toBe("ok");
  expect(await agent.rankVacancies(searchId, 0)).toBe("ok");
  expect(await agent.pickVacancies(searchId)).toEqual([1, 2, 3]);
  expect(await agent.evaluateVacancy(searchId, 1)).toBe("ok");
  expect(await agent.evaluateVacancy(searchId, 1)).toBe("ok");

  expect(askYesNo).toHaveBeenCalledOnce();
  expect(evaluate).toHaveBeenCalledOnce();
  await agent.onWorkflowComplete("SearchWorkflow", searchId);
  await agent.onWorkflowComplete("SearchWorkflow", searchId);
  expect(await reservations()).toEqual([{ neurons: RANKING_NEURONS + EVALUATION_NEURONS, settled: 1 }]);
});

// The lists are complete, so they also prove that nothing private is logged.
it("logs every step of a search once", async () => {
  const lines = collectLogs();
  const { agent, searchId } = await searchWithoutWorkflow();
  vi.useFakeTimers({ toFake: ["Date"] });
  askYesNo.mockResolvedValueOnce({ status: "busy" }).mockImplementationOnce(async (_state, _question, items) => {
    vi.advanceTimersByTime(27_000);
    return rankAll(items, 0.9);
  });
  evaluate.mockImplementation(async () => {
    vi.advanceTimersByTime(12_000);
    return { status: "ok", value: ANSWER, neurons: 17.4 };
  });

  await agent.loadVacancies(searchId);
  await runInDurableObject(agent, (instance) =>
    expect(instance.rankVacancies(searchId, 0)).rejects.toThrow("busy"),
  );
  for (let i = 0; i < 2; i++) await agent.rankVacancies(searchId, 0);
  await agent.pickVacancies(searchId);
  for (const id of [1, 1, 2, 3]) await agent.evaluateVacancy(searchId, id);
  for (let i = 0; i < 2; i++) await agent.onWorkflowComplete("SearchWorkflow", searchId);

  const label = `search ${searchId.slice(0, 8)}`;
  expect(lines).toEqual([
    `log ${label}: 3 vacancies to rank`,
    `warn ${label}: the model is busy`,
    `log ${label}: ranked 3 of 3, 27 s`,
    `log ${label}: 3 vacancies to evaluate`,
    `log ${label}: evaluated 1 of 3, 12 s`,
    `log ${label}: evaluated 2 of 3, 12 s`,
    `log ${label}: evaluated 3 of 3, 12 s`,
    `log ${label}: done, 82 neurons`,
  ]);
});

it.each<[string, (agent: SessionAgent, searchId: string) => unknown]>([
  ["cancelled", (agent) => agent.cancelSearch()],
  ["interrupted", (agent, searchId) => agent.onWorkflowError("SearchWorkflow", searchId)],
  [
    "quota",
    (agent, searchId) => {
      askYesNo.mockResolvedValueOnce({ status: "quota" });
      return agent.rankVacancies(searchId, 0);
    },
  ],
])("logs the end of a stopped search once, and nothing after it: %s", async (reason, stop) => {
  const lines = collectLogs();
  const { agent, searchId } = await searchWithoutWorkflow();
  await agent.loadVacancies(searchId);

  await runInDurableObject(agent, async (instance) => {
    askYesNo.mockImplementationOnce(async (_state, _question, items) => {
      await stop(instance, searchId);
      return rankAll(items, 0.9);
    });
    await instance.rankVacancies(searchId, 0);
    await instance.onWorkflowComplete("SearchWorkflow", searchId);
    await instance.onWorkflowError("SearchWorkflow", searchId);
  });

  const label = `search ${searchId.slice(0, 8)}`;
  expect(lines).toEqual([`log ${label}: 3 vacancies to rank`, `log ${label}: stopped (${reason})`]);
});

it("does not call the model if the quota runs out while the description is loading", async () => {
  const { agent, searchId } = await searchWithoutWorkflow();
  await agent.loadVacancies(searchId);
  await agent.rankVacancies(searchId, 0);
  await agent.pickVacancies(searchId);
  evaluate.mockResolvedValue({ status: "quota" });
  let isStopped = false;
  vi.mocked(fetch).mockImplementation(async (input) => {
    if (String(input).endsWith("/2")) while (!isStopped) await scheduler.wait(1);
    return greenhouse(String(input));
  });

  const late = agent.evaluateVacancy(searchId, 2);
  expect(await agent.evaluateVacancy(searchId, 1)).toBe("quota");
  isStopped = true;

  expect(await late).toBe("gone");
  expect(evaluate).toHaveBeenCalledOnce();
});

it("refuses a search without a resume, during another search and above the session limit", async () => {
  const session = await createSession();
  const withoutResume = await postSearch(session);
  expect(withoutResume.status).toBe(409);
  expect(await readError(withoutResume)).toMatch(/Upload your resume/);

  let isReleased = false;
  askYesNo.mockImplementation(async (_state, _question, items) => {
    while (!isReleased) await scheduler.wait(1);
    return rankAll(items, 0.9);
  });
  await uploadResume(session);
  const parallel = await postSearch(session);
  expect(parallel.status).toBe(409);
  expect(await readError(parallel)).toMatch(/already running/);
  isReleased = true;
  await waitForEnd(session);

  expect((await postSearch(session)).status).toBe(202);
  await waitForEnd(session);
  const third = await postSearch(session);
  expect(third.status).toBe(429);
  expect(await readError(third)).toMatch(/all 2 searches/);
  expect(await getResults(session)).toMatchObject({ search: { status: "done" }, results: [{}, {}, {}] });
});

it("accepts the resume when the application limit refuses the search", async () => {
  await limits.reserve("others", APP_NEURONS_PER_DAY);
  const session = await createSession();
  await uploadResume(session);

  expect(await getResults(session)).toEqual({ hasResume: true, search: null, results: [] });
  const refused = await postSearch(session);
  expect(refused.status).toBe(429);
  expect(await readError(refused)).toMatch(/application has reached/);

  await limits.release("others");
  expect((await postSearch(session)).status).toBe(202);
  await waitForEnd(session);
});

it("allows new searches on the next UTC day and keeps the old ones", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-01T23:59:59Z") });
  const { agent } = await searchWithoutWorkflow();
  // Every search ends before the next one starts.
  vi.mocked(SessionAgent.prototype.getWorkflowStatus).mockResolvedValue({ status: "complete" });
  expect(await agent.startSearch()).toBe("started");
  expect(await agent.startSearch()).toBe("session_limit");

  vi.setSystemTime("2027-03-02T00:00:00Z");
  expect(await agent.startSearch()).toBe("started");
  expect(await agent.startSearch()).toBe("started");
  expect(await agent.startSearch()).toBe("session_limit");

  const numbers = await runInDurableObject(agent, (_, { storage }) =>
    storage.sql.exec("SELECT number FROM search").toArray().map(({ number }) => number),
  );
  expect(numbers).toEqual([1, 2, 3, 4]);
});

it("starts one search for two parallel requests", async () => {
  const { session } = await firstSearch();

  const responses = await Promise.all([postSearch(session), postSearch(session)]);

  expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
  await waitForEnd(session);
  expect(await introspector.get()).toHaveLength(2);
});

it.each([
  ["the Workflow", () => vi.spyOn(SessionAgent.prototype, "runWorkflow")],
  ["Limits", () => vi.spyOn(Limits.prototype, "reserve")],
])("does not count a search that %s fails to start, and returns its neurons", async (_name, spyOnFailing) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const failing = spyOnFailing().mockImplementation(() => {
    throw new Error("It is down");
  });
  const session = await createSession();
  await uploadResume(session);
  for (let i = 0; i < 3; i++) expect((await postSearch(session)).status).toBe(503);

  expect(await reservations()).toEqual([]);
  expect((await getResults(session)).search).toBeNull();
  failing.mockRestore();
  expect((await postSearch(session)).status).toBe(202);
  await waitForEnd(session);
});

it.each([
  ["the results are read", async (session: Session) => void (await getResults(session))],
  ["a new search starts", async (session: Session) => void (await postSearch(session))],
])("closes a search whose Workflow died without a callback when %s", async (_name, act) => {
  const { session, agent, searchId } = await searchWithoutWorkflow();
  await agent.loadVacancies(searchId);
  await agent.rankVacancies(searchId, 0);
  expect((await getResults(session)).search?.status).toBe("running");

  // No instance has this ID.
  vi.mocked(SessionAgent.prototype.getWorkflowStatus).mockRestore();
  vi.mocked(SessionAgent.prototype.runWorkflow).mockRestore();
  await act(session);

  const [closed] = await runInDurableObject(agent, (_, { storage }) =>
    storage.sql.exec("SELECT status, message FROM search WHERE workflow_id = ?", searchId).toArray(),
  );
  expect(closed).toEqual({ status: "stopped", message: expect.stringContaining("interrupted") });
  expect((await reservations())[0]).toEqual({ neurons: RANKING_NEURONS, settled: 1 });
  // The session limit allows one more search, and it is not blocked by the dead one.
  await postSearch(session);
  expect((await waitForEnd(session)).search?.status).toBe("done");
});

it("does not start a second search when the state of the first is unknown", async () => {
  const { session } = await searchWithoutWorkflow();
  vi.mocked(SessionAgent.prototype.getWorkflowStatus).mockRejectedValue(new Error("Workflows is down"));

  expect((await postSearch(session)).status).toBe(409);
});

it("stops the search and stores nothing more when the session is deleted", async () => {
  let isDeleted = false;
  let answers = 0;
  evaluate.mockImplementation(async () => {
    while (!isDeleted) await scheduler.wait(1);
    answers++;
    return { status: "ok", value: ANSWER, neurons: EVALUATION_NEURONS };
  });
  const session = await createSession();
  await uploadResume(session);
  await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(3), { timeout: 10_000 });
  const searchId = await readSearchId(session);

  expect((await deleteSession(session.cookie, headers(session))).status).toBe(204);
  isDeleted = true;
  await vi.waitFor(() => expect(answers).toBe(3));
  const agent = env.SessionAgent.getByName(session.id);
  expect(await agent.evaluateVacancy(searchId, 1)).toBe("gone");
  expect(await agent.loadVacancies(searchId)).toBe(0);
  expect(await agent.pickVacancies(searchId)).toEqual([]);
  const stored = await runInDurableObject(agent, (_, { storage }) =>
    ["evaluations", "ranking", "search"].flatMap((table) => storage.sql.exec(`SELECT * FROM ${table}`).toArray()),
  );
  expect(stored).toEqual([]);

  // The rest is erased by a timer.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
  await runDurableObjectAlarm(agent);
  await expect(env.SearchWorkflow.get(searchId)).rejects.toThrow("not_found");
  // The calls in flight were still paid for, and nobody knows how much: the estimate stays.
  expect(await reservations()).toEqual([{ neurons: SEARCH_RESERVED_NEURONS, settled: 0 }]);
});

it("returns the neurons when the session is deleted before its search starts", async () => {
  const session = await createSession();
  await uploadResume(session);
  await waitForEnd(session);
  const agent = env.SessionAgent.getByName(session.id);

  const status = await runInDurableObject(agent, async (instance) => {
    const starting = instance.startSearch();
    await instance.deleteSession();
    return starting;
  });

  expect(status).not.toBe("started");
  expect((await reservations()).filter(({ neurons }) => neurons === SEARCH_RESERVED_NEURONS)).toEqual([]);
});
