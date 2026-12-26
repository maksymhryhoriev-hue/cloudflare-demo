import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../../src/client/App";
import type { ResultsMessage, ResultsResponse, SearchState, VacancyResult } from "../../src/shared/api";

interface SocketHandlers {
  onOpen: () => void;
  onError: () => void;
  onMessage: (event: { data: string }) => void;
}
const socket = vi.hoisted(() => ({ handlers: {} as SocketHandlers }));
vi.mock("agents/react", () => ({
  useAgent(options: SocketHandlers) {
    socket.handlers = options;
    return {};
  },
}));
const sendMessage = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/ai-chat/react", () => ({
  useAgentChat: () => ({ messages: [], status: "ready", sendMessage }),
}));

const RUNNING: SearchState = {
  status: "running",
  stage: "loading",
  done: 0,
  total: 0,
  isRetrying: false,
  message: "",
};
const DONE: SearchState = { ...RUNNING, status: "done", stage: "evaluating", done: 20, total: 20 };
const VACANCY: VacancyResult = {
  id: 1,
  title: "Systems Engineer",
  url: "https://example.com/jobs/1",
  locations: ["Lisbon", "London"],
  score: 62,
  isNew: false,
  requirements: [
    { text: "Go", importance: "required", match: "yes", evidence: "Go services for 5 years" },
    { text: "Rust", importance: "required", match: "no", evidence: "" },
    { text: "Kafka", importance: "nice", match: "partial", evidence: "Kafka basics" },
  ],
};

const user = userEvent.setup();
const resultsRequest = vi.fn<() => Promise<Response>>();
const otherRequest = vi.fn<(request: string) => Response>();

beforeEach(() => {
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/login") return Response.json({ token: "token-1" });
    if (path === "/api/chat/get-messages") return Response.json([]);
    if (path === "/api/results") return resultsRequest();
    return otherRequest(`${init?.method} ${path}`);
  });
});

afterEach(() => {
  cleanup();
  resultsRequest.mockReset();
  otherRequest.mockReset();
  sendMessage.mockReset();
  vi.unstubAllGlobals();
});

function serverHas(search: SearchState | null, results: VacancyResult[] = []) {
  resultsRequest.mockImplementation(async () =>
    Response.json({ hasResume: true, search, results } satisfies ResultsResponse),
  );
}

async function openResults() {
  render(<App />);
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Open session" }));
  await screen.findByRole("heading", { name: "Your results" });
}

function receive(search: SearchState, results: VacancyResult[] = []) {
  const message: ResultsMessage = { type: "results", hasResume: true, search, results };
  return act(async () => socket.handlers.onMessage({ data: JSON.stringify(message) }));
}

const button = (name: string) => screen.getByRole("button", { name });

test("shows a vacancy with its score, gaps and quotes", async () => {
  serverHas(DONE, [VACANCY, { ...VACANCY, id: 2, title: "Data Engineer", isNew: true, requirements: [] }]);
  await openResults();

  const link = screen.getByRole("link", { name: "Systems Engineer" });
  expect(link.getAttribute("href")).toBe("https://example.com/jobs/1");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  const vacancy = within(link.closest("li")!);
  expect(vacancy.getByText("62")).toBeTruthy();
  expect(vacancy.getByText("Lisbon · London")).toBeTruthy();
  expect(vacancy.queryByText("New")).toBeNull();

  const [gaps] = vacancy.getAllByRole("list");
  expect(within(gaps!).getAllByRole("listitem").map((gap) => gap.textContent)).toEqual(["Rust", "Kafka (partly met)"]);

  await user.click(vacancy.getByText("All requirements (3)"));
  expect(vacancy.getByText("Go services for 5 years")).toBeTruthy();

  const newVacancy = within(screen.getByRole("link", { name: "Data Engineer" }).closest("li")!);
  expect(newVacancy.getByText("New")).toBeTruthy();
  expect(newVacancy.getByText("No gaps found.")).toBeTruthy();
});

test("follows the search from the vacancy list to its end", async () => {
  serverHas(RUNNING);
  await openResults();
  const status = () => screen.getByRole("status").textContent;
  expect(status()).toBe("Loading the vacancy list…");
  expect(screen.getByRole("progressbar").hasAttribute("value")).toBe(false);
  expect(button("Find vacancies")).toHaveProperty("disabled", true);
  resultsRequest.mockClear();

  // A repeated search may have nothing new to rank.
  await receive({ ...RUNNING, stage: "ranking" });
  expect(status()).toBe("Ranking the vacancies");

  await receive({ ...RUNNING, stage: "ranking", done: 192, total: 542 });
  expect(status()).toBe("Ranking the vacancies: 192 of 542");
  expect(screen.getByRole("progressbar", { name: "Search progress" })).toMatchObject({ value: 192, max: 542 });

  await receive({ ...RUNNING, stage: "ranking", done: 192, total: 542, isRetrying: true });
  expect(screen.getByText("The AI model is busy, trying again…")).toBeTruthy();

  await receive({ ...RUNNING, stage: "evaluating", done: 5, total: 20 }, [VACANCY]);
  expect(status()).toBe("Evaluating the best ones: 5 of 20");
  expect(screen.getByRole("progressbar")).toMatchObject({ value: 5, max: 20 });
  expect(screen.getByRole("link", { name: "Systems Engineer" })).toBeTruthy();

  await receive(DONE, [VACANCY]);
  expect(status()).toBe("Evaluated 20 of 20 vacancies.");
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(button("Find more")).toHaveProperty("disabled", false);
  expect(resultsRequest).not.toHaveBeenCalled();
});

test("the chat is locked until the first result arrives, and keeps a typed text", async () => {
  serverHas(null);
  await openResults();
  const input = screen.getByLabelText(/^Message/);
  await user.type(input, "I want Go");

  await receive({ ...RUNNING, stage: "ranking", done: 64, total: 542 });
  expect(input).toHaveProperty("disabled", true);
  // The search can start between the last key and Enter, so the field still has the focus.
  fireEvent.keyDown(input, { key: "Enter" });
  expect(sendMessage).not.toHaveBeenCalled();

  await receive({ ...RUNNING, stage: "evaluating", done: 1, total: 20 }, [VACANCY]);
  expect(input).toHaveProperty("disabled", false);
  await user.type(input, "{Enter}");
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "I want Go" });
});

test.each<[string, Partial<SearchState>, string]>([
  ["during the ranking", { stage: "ranking", done: 192, total: 542 }, "Ranked 192 of 542 vacancies.It stopped."],
  ["during the evaluation", { stage: "evaluating", done: 5, total: 20 }, "Evaluated 5 of 20 vacancies.It stopped."],
  ["before the number of vacancies is known", {}, "It stopped."],
])("tells how far a search came that stopped %s", async (_name, progress, text) => {
  serverHas({ ...RUNNING, ...progress, status: "stopped", message: "It stopped." });
  await openResults();
  expect(screen.getByRole("status").textContent).toBe(text);
});

test("the counter is not read aloud with every change", async () => {
  serverHas({ ...RUNNING, stage: "evaluating", done: 5, total: 20 });
  await openResults();
  expect(within(screen.getByRole("status")).getByText(": 5 of 20").getAttribute("aria-hidden")).toBe("true");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("5 of 20");
});

test("a lost connection is reported until it is back, and does not bring back an older state", async () => {
  serverHas({ ...RUNNING, stage: "evaluating", done: 5, total: 20 }, [VACANCY]);
  await openResults();
  resultsRequest.mockClear();
  const { promise, resolve } = Promise.withResolvers<Response>();
  resultsRequest.mockReturnValueOnce(promise);

  await act(async () => socket.handlers.onError());
  expect(screen.getByRole("alert").textContent).toMatch("The connection is lost");
  expect(screen.getByRole("link", { name: "Systems Engineer" })).toBeTruthy();

  await act(async () => socket.handlers.onOpen());
  await receive(DONE, [VACANCY]);
  await act(async () => resolve(Response.json({ hasResume: true, search: RUNNING, results: [] })));

  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Evaluated 20 of 20 vacancies.")).toBeTruthy();
  expect(resultsRequest).toHaveBeenCalledOnce();
});

test("a server that cannot be reached is reported once", async () => {
  serverHas(DONE, [VACANCY]);
  await openResults();
  resultsRequest.mockRejectedValue(new TypeError("Failed to fetch"));

  await act(async () => socket.handlers.onError());

  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("link", { name: "Systems Engineer" })).toBeTruthy();
});

test("stops a running search", async () => {
  serverHas({ ...RUNNING, stage: "evaluating", done: 5, total: 20 }, [VACANCY]);
  await openResults();
  otherRequest.mockReturnValueOnce(new Response(null, { status: 204 }));

  await user.click(button("Stop search"));
  const stopped: SearchState = { ...DONE, status: "stopped", done: 5, message: "You stopped it." };
  await receive(stopped, [VACANCY]);

  expect(otherRequest).toHaveBeenCalledExactlyOnceWith("DELETE /api/search");
  expect(screen.getByText("You stopped it.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stop search" })).toBeNull();
  expect(button("Find more")).toHaveProperty("disabled", false);
});

test("starts the next search", async () => {
  serverHas(DONE, [VACANCY]);
  await openResults();
  otherRequest.mockReturnValueOnce(new Response(null, { status: 202 }));

  await user.click(button("Find more"));
  await receive(RUNNING, [VACANCY]);

  expect(otherRequest).toHaveBeenCalledExactlyOnceWith("POST /api/search");
  expect(screen.getByText("Loading the vacancy list…")).toBeTruthy();
  expect(button("Find more")).toHaveProperty("disabled", true);
});

test("a session whose first search was refused can start it, and a refusal is shown", async () => {
  serverHas(null);
  await openResults();
  otherRequest.mockReturnValueOnce(Response.json({ error: "All searches are used." }, { status: 429 }));

  await user.click(button("Find vacancies"));

  expect((await screen.findByRole("alert")).textContent).toBe("All searches are used.");
  expect(button("Find vacancies")).toHaveProperty("disabled", false);
});

test("a refused connection with an expired token returns to the login screen", async () => {
  serverHas(DONE, [VACANCY]);
  await openResults();
  resultsRequest.mockResolvedValueOnce(Response.json({ error: "The token is not valid" }, { status: 401 }));

  await act(async () => socket.handlers.onError());

  expect(screen.getByRole("status").textContent).toMatch("Your access has expired");
  expect(button("Open session")).toBeTruthy();
});

test("deletes everything only after the confirmation", async () => {
  serverHas(DONE, [VACANCY]);
  await openResults();
  otherRequest.mockReturnValueOnce(new Response(null, { status: 204 }));

  await user.click(screen.getByText("Delete everything"));
  expect(otherRequest).not.toHaveBeenCalled();
  await user.click(button("Yes, delete everything"));

  expect(otherRequest).toHaveBeenCalledExactlyOnceWith("DELETE /api/session");
  const notice = await screen.findByRole("status");
  expect(notice.textContent).toMatch("Everything is deleted");
  expect(document.activeElement).toBe(notice);
  expect(screen.queryByRole("link", { name: "Systems Engineer" })).toBeNull();
});

test("a failed deletion is reported and the session stays open", async () => {
  serverHas(DONE, [VACANCY]);
  await openResults();
  otherRequest.mockReturnValueOnce(new Response("<html>", { status: 500 }));

  await user.click(screen.getByText("Delete everything"));
  await user.click(button("Yes, delete everything"));

  expect((await screen.findByRole("alert")).textContent).toMatch("error 500");
  expect(screen.getByRole("link", { name: "Systems Engineer" })).toBeTruthy();
});
