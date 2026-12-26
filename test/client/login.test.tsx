import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../../src/client/App";
import { MAX_PDF_BYTES, MAX_RESUME_CHARS } from "../../src/server/config";
import type { ResultsResponse } from "../../src/shared/api";

vi.mock("agents/react", () => ({ useAgent: () => ({}) }));
vi.mock("@cloudflare/ai-chat/react", () => ({ useAgentChat: () => ({ messages: [], status: "ready" }) }));

const PASSWORD = "correct horse";
const NO_RESUME: ResultsResponse = { hasResume: false, search: null, results: [] };
const WITH_RESUME: ResultsResponse = { ...NO_RESUME, hasResume: true };

const fetchMock = vi.fn<typeof fetch>();
const user = userEvent.setup();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

function answer(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
}

/** The results are followed by a request for the chat history. */
function answerResults() {
  answer(200, WITH_RESUME);
  answer(200, []);
}

async function openSession() {
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Open session" }));
}

/** Logs in to a session without a resume and stops on the upload screen. */
async function openUploadScreen() {
  answer(200, { token: "token-1" });
  answer(200, NO_RESUME);
  render(<App />);
  await openSession();
  await screen.findByRole("heading", { name: "Upload your resume" });
}

async function uploadText(text: string) {
  await user.click(screen.getByLabelText("Text"));
  await user.click(screen.getByLabelText(/^Resume text/));
  await user.paste(text);
  await user.click(screen.getByRole("button", { name: /^Upload/ }));
}

async function uploadPdf(file: File) {
  await user.upload(screen.getByLabelText(/^Resume in PDF/), file);
  await user.click(screen.getByRole("button", { name: /^Upload/ }));
}

function lastRequest() {
  const [path, init] = fetchMock.mock.lastCall!;
  return { path, method: init?.method, headers: new Headers(init?.headers), body: init?.body };
}

test("a new session starts with the upload screen", async () => {
  answer(200, { token: "token-1" });
  answer(200, NO_RESUME);
  render(<App />);

  await user.type(screen.getByLabelText(/^New password/), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Start new session" }));

  expect(await screen.findByRole("heading", { name: "Upload your resume" })).toBeTruthy();
  expect(fetchMock.mock.calls[0]).toMatchObject(["/api/session", { body: JSON.stringify({ password: PASSWORD }) }]);
  expect(lastRequest().path).toBe("/api/results");
  expect(lastRequest().headers.get("Authorization")).toBe("Bearer token-1");
});

test("an existing session with a resume opens the results, the token stays out of storage and URL", async () => {
  answer(200, { token: "token-1" });
  answerResults();
  render(<App />);

  await openSession();

  expect(await screen.findByRole("heading", { name: "Your results" })).toBeTruthy();
  expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/login");
  expect(localStorage.length + sessionStorage.length).toBe(0);
  expect(location.href).not.toContain("token-1");
});

test.each([
  [401, "Wrong password"],
  [429, "Too many wrong passwords. Try again in 15 minutes."],
])("a login refused with %i shows the text of the server", async (status, error) => {
  answer(status, { error });
  render(<App />);

  await openSession();

  expect((await screen.findByRole("alert")).textContent).toBe(error);
  expect(screen.getByRole("button", { name: "Open session" })).toHaveProperty("disabled", false);
});

test("a login that does not reach the server shows an error", async () => {
  fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  render(<App />);

  await openSession();

  expect((await screen.findByRole("alert")).textContent).toMatch("Could not reach the server");
});

test("both forms are locked while a login runs", async () => {
  fetchMock.mockReturnValueOnce(new Promise(() => {}));
  render(<App />);

  await openSession();
  await user.type(screen.getByLabelText("Password"), "{Enter}");

  expect(screen.getByRole("button", { name: "Open session" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Start new session" })).toHaveProperty("disabled", true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("results that fail to load can be requested again", async () => {
  answer(200, { token: "token-1" });
  fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 500 }));
  answerResults();
  render(<App />);

  await openSession();
  expect((await screen.findByRole("alert")).textContent).toMatch("error 500");
  await user.click(screen.getByRole("button", { name: "Try again" }));

  expect(await screen.findByRole("heading", { name: "Your results" })).toBeTruthy();
});

test("uploads a PDF and opens the results", async () => {
  await openUploadScreen();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));
  answerResults();
  const file = new File(["%PDF-1.7"], "resume.pdf", { type: "application/pdf" });

  await uploadPdf(file);

  expect(await screen.findByRole("heading", { name: "Your results" })).toBeTruthy();
  const [path, init] = fetchMock.mock.calls[2]!;
  expect(path).toBe("/api/resume");
  expect(init?.body).toBe(file);
  expect(new Headers(init?.headers).get("Content-Type")).toBe("application/pdf");
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token-1");
});

test("a refused text shows the reason and stays in the form", async () => {
  await openUploadScreen();
  answer(429, { error: "The daily limit is used up." });

  await uploadText("Go developer");

  expect((await screen.findByRole("alert")).textContent).toBe("The daily limit is used up.");
  expect(screen.getByLabelText(/^Resume text/)).toHaveProperty("value", "Go developer");
  expect(lastRequest()).toMatchObject({ path: "/api/resume", method: "POST", body: "Go developer" });
  expect(lastRequest().headers.get("Content-Type")).toBe("text/plain");
});

test("obvious mistakes are reported without a request", async () => {
  await openUploadScreen();
  const requests = fetchMock.mock.calls.length;
  const alertText = () => screen.getByRole("alert").textContent;

  await user.click(screen.getByRole("button", { name: /^Upload/ }));
  expect(alertText()).toBe("Choose a PDF file.");
  await uploadPdf(new File([], "resume.pdf", { type: "application/pdf" }));
  expect(alertText()).toBe("The file is empty.");
  await uploadPdf(new File([new Uint8Array(MAX_PDF_BYTES + 1)], "resume.pdf", { type: "application/pdf" }));
  expect(alertText()).toBe("The file is larger than 2 MB.");
  await uploadText("  \n ");
  expect(alertText()).toBe("Paste the text of your resume.");
  await uploadText("a".repeat(MAX_RESUME_CHARS + 1));
  expect(alertText()).toBe("The text has 10,001 characters, the limit is 10,000.");

  expect(fetchMock).toHaveBeenCalledTimes(requests);
});

test("an expired token returns to the login screen, and a new login works", async () => {
  await openUploadScreen();
  answer(401, { error: "The token is not valid" });

  await uploadText("Go developer");

  expect(await screen.findByText(/^Your access has expired/)).toBeTruthy();
  answer(200, { token: "token-2" });
  answerResults();
  await openSession();
  expect(await screen.findByRole("heading", { name: "Your results" })).toBeTruthy();
  expect(lastRequest().headers.get("Authorization")).toBe("Bearer token-2");
});
