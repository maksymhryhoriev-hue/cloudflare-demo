import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_PDF_BYTES, MAX_RESUME_CHARS } from "../src/server/config";
import type { Requirement } from "../src/server/score";
import { saveEvaluation, updateClosed } from "../src/server/search-data";
import { SessionAgent } from "../src/server/session-agent";
import type { ErrorResponse, ResultsResponse } from "../src/shared/api";
import { createSession, deleteSession, ORIGIN, request } from "./session";

type Session = Awaited<ReturnType<typeof createSession>>;

const RESUME = "Jane Example, engineer";
const REQUIREMENTS: Requirement[] = [
  { text: "Go", importance: "required", match: "partial", evidence: "Jane's \"Go\" service" },
];

// Searches here are only rows in the database. The real ones are in search.test.ts.
beforeEach(() => {
  vi.spyOn(SessionAgent.prototype, "startSearch").mockResolvedValue("unavailable");
  vi.spyOn(SessionAgent.prototype, "getWorkflowStatus").mockResolvedValue({ status: "running" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function upload({ cookie, token }: Session, body: BodyInit, contentType = "text/plain") {
  return request("/api/resume", {
    method: "POST",
    body,
    headers: { Cookie: cookie, Origin: ORIGIN, Authorization: `Bearer ${token}`, "Content-Type": contentType },
  });
}

async function readError(response: Response) {
  return (await response.json<ErrorResponse>()).error;
}

async function getResults({ cookie, token }: Session) {
  const response = await request("/api/results", { headers: { Cookie: cookie, Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(200);
  return response.json<ResultsResponse>();
}

function runSql<T>({ id }: Session, callback: (sql: SqlStorage) => T) {
  return runInDurableObject(env.SessionAgent.getByName(id), (_agent, state) => callback(state.storage.sql));
}

function storedResumes(session: Session) {
  return runSql(session, (sql) => sql.exec("SELECT text FROM resume").toArray());
}

function startSearch(sql: SqlStorage, number: number) {
  sql.exec(
    `INSERT INTO search (number, workflow_id, day, status, stage, total)
      VALUES (?, 'id', '2027-03-01', 'running', 'evaluating', 20)`,
    number,
  );
}

function job(id: number) {
  return { id, title: `Job ${id}`, url: `https://example.com/${id}`, locations: ["Lisbon", "London"] };
}

function save(sql: SqlStorage, searchNo: number, id: number, score: number) {
  saveEvaluation(sql, searchNo, job(id), { status: "ok", score, requirements: REQUIREMENTS });
}

function mockConversion(convert: () => Promise<ConversionResponse>) {
  return vi.spyOn(env.AI, "toMarkdown").mockImplementation(convert);
}

function converted(data: string): ConversionResponse {
  return { id: "1", name: "resume.pdf", mimeType: "application/pdf", format: "markdown", tokens: 1, data };
}

it("stores pasted text without contacts", async () => {
  const session = await createSession();
  expect(await getResults(session)).toEqual({ hasResume: false, search: null, results: [] });

  expect((await upload(session, `${RESUME}, jane@example.com`, "text/plain;charset=UTF-8")).status).toBe(202);

  expect(await storedResumes(session)).toEqual([{ text: `${RESUME},` }]);
  expect(await getResults(session)).toEqual({ hasResume: true, search: null, results: [] });
});

it("stores the text of a PDF", async () => {
  const session = await createSession();
  const conversion = mockConversion(async () => converted(RESUME));

  expect((await upload(session, "%PDF-1.7", "application/pdf")).status).toBe(202);

  expect(conversion).toHaveBeenCalledOnce();
  expect(await storedResumes(session)).toEqual([{ text: RESUME }]);
});

it("refuses a second resume and keeps the first", async () => {
  const session = await createSession();
  await upload(session, RESUME);

  const response = await upload(session, "Another resume");

  expect(response.status).toBe(409);
  expect(await readError(response)).toMatch(/Reload the page.*new session/);
  expect(await storedResumes(session)).toEqual([{ text: RESUME }]);
});

it("stores only one of two parallel uploads", async () => {
  const session = await createSession();
  // The first conversion ends only after the second one has started, so both are past the first check.
  let started = 0;
  mockConversion(async () => {
    started++;
    while (started < 2) await scheduler.wait(1);
    return converted(RESUME);
  });

  const responses = await Promise.all([1, 2].map(() => upload(session, "%PDF-1.7", "application/pdf")));

  expect(started).toBe(2);
  expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
  expect(await storedResumes(session)).toHaveLength(1);
});

it("does not store a resume in a session deleted during the conversion", async () => {
  const session = await createSession();
  mockConversion(async () => {
    await deleteSession(session.cookie, { Origin: ORIGIN, Authorization: `Bearer ${session.token}` });
    return converted(RESUME);
  });

  expect((await upload(session, "%PDF-1.7", "application/pdf")).status).toBe(401);
  expect(await storedResumes(session)).toEqual([]);
});

it.each(["application/pdf", "text/plain"])("stops reading an endless body of type %s", async (contentType) => {
  const session = await createSession();
  let sent = 0;
  // A stream has no Content-Length.
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 65_536;
      controller.enqueue(new Uint8Array(65_536));
    },
  });

  expect((await upload(session, endless, contentType)).status).toBe(413);
  expect(sent).toBeLessThan(2 * MAX_PDF_BYTES);
});

it.each([
  ["another content type", "{}", "application/json", 415, /PDF file or as plain text/],
  ["a file that is not a PDF", "PNG", "application/pdf", 415, /not a PDF/],
  ["empty text", " ", "text/plain", 422, /No text/],
  ["text that is too long", "a".repeat(MAX_RESUME_CHARS + 1), "text/plain", 413, /10,000 characters/],
])("refuses %s", async (_name, body, contentType, status, error) => {
  const session = await createSession();

  const response = await upload(session, body, contentType);

  expect(response.status).toBe(status);
  expect(await readError(response)).toMatch(error);
  expect(await storedResumes(session)).toEqual([]);
});

it("suggests pasting the text when the conversion fails, and accepts it afterwards", async () => {
  const session = await createSession();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mockConversion(async () => {
    throw new Error(`Request failed: ${RESUME}`);
  });

  const response = await upload(session, "%PDF-1.7", "application/pdf");

  expect(response.status).toBe(503);
  expect(await readError(response)).toMatch(/Paste the text/);
  expect(JSON.stringify(log.mock.calls)).not.toContain(RESUME);
  expect((await upload(session, RESUME)).status).toBe(202);
});

it("refuses to upload, to search or to show results without a token", async () => {
  const session = { ...(await createSession()), token: "wrong" };

  expect((await upload(session, RESUME)).status).toBe(401);
  expect((await request("/api/results", { headers: { Cookie: session.cookie } })).status).toBe(401);
  const headers = { Cookie: session.cookie, Origin: ORIGIN };
  expect((await request("/api/search", { method: "POST", headers })).status).toBe(401);
});

it("returns the 10 best vacancies in a stable order, none of them new in the first search", async () => {
  const session = await createSession();
  await runSql(session, (sql) => {
    startSearch(sql, 1);
    for (const id of [12, 3, 7]) save(sql, 1, id, 80);
    for (let id = 20; id < 30; id++) save(sql, 1, id, id);
    saveEvaluation(sql, 1, job(1), { status: "failed" });
  });

  const { search, results } = await getResults(session);

  expect(results.map(({ id }) => id)).toEqual([3, 7, 12, 29, 28, 27, 26, 25, 24, 23]);
  expect(results[0]).toEqual({ ...job(3), score: 80, isNew: false, requirements: REQUIREMENTS });
  expect(results.some(({ isNew }) => isNew)).toBe(false);
  expect(search).toEqual({
    status: "running",
    stage: "evaluating",
    done: 14,
    total: 20,
    isRetrying: false,
    message: "",
  });
});

it("marks the vacancies of the latest search as new", async () => {
  const session = await createSession();
  await runSql(session, (sql) => {
    startSearch(sql, 1);
    save(sql, 1, 1, 90);
    saveEvaluation(sql, 1, job(2), { status: "failed" });
    startSearch(sql, 2);
    save(sql, 2, 2, 70);
  });

  const { search, results } = await getResults(session);

  expect(results.map(({ id, isNew }) => [id, isNew])).toEqual([
    [1, false],
    [2, true],
  ]);
  expect(search?.done).toBe(1);
});

it("does not replace a successful evaluation", async () => {
  const session = await createSession();
  await runSql(session, (sql) => {
    startSearch(sql, 1);
    save(sql, 1, 1, 90);
    save(sql, 1, 1, 50);
    saveEvaluation(sql, 1, job(1), { status: "failed" });
  });

  expect((await getResults(session)).results).toMatchObject([{ id: 1, score: 90 }]);
});

it("hides closed vacancies until they are open again", async () => {
  const session = await createSession();
  const visibleIds = async () => (await getResults(session)).results.map(({ id }) => id);
  await runSql(session, (sql) => {
    save(sql, 1, 1, 90);
    save(sql, 1, 2, 80);
    updateClosed(sql, [2, 3]);
  });
  expect(await visibleIds()).toEqual([2]);

  await runSql(session, (sql) => updateClosed(sql, [1, 2]));
  expect(await visibleIds()).toEqual([1, 2]);
});

it("deletes the resume and all search data with the session", async () => {
  const session = await createSession();
  await upload(session, RESUME);
  await runSql(session, (sql) => {
    startSearch(sql, 1);
    save(sql, 1, 1, 90);
    sql.exec("INSERT INTO ranking VALUES (1, 'Job', 'https://example.com', '', '[]', '', 0, 0.9, NULL)");
  });

  await deleteSession(session.cookie, { Origin: ORIGIN, Authorization: `Bearer ${session.token}` });

  const rows = await runSql(session, (sql) =>
    ["resume", "ranking", "evaluations", "search"].flatMap((table) => sql.exec(`SELECT * FROM ${table}`).toArray()),
  );
  expect(rows).toEqual([]);
});
