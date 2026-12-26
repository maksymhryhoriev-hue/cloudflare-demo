import { afterEach, describe, expect, it, vi } from "vitest";
import { workersAi } from "../src/server/ai";
import { MAX_MESSAGE_CHARS, MODELS, resolveModelIds } from "../src/server/config";
import type { Job } from "../src/server/jobs";
import { pickCandidates, rankBatch, splitIntoBatches } from "../src/server/rank";

const RESUME = "Jane Example, backend engineer";
const IDS = resolveModelIds({ OLLAMA_MODEL: "" });

function job(id: number, fields: Partial<Job> = {}): Job {
  return {
    id,
    title: `Engineer ${id}`,
    url: `https://example.com/${id}`,
    department: "Engineering",
    locations: ["Lisbon, Portugal", "London, UK"],
    workFormat: "Hybrid",
    publishedAt: "2026-12-15T11:14:49-05:00",
    ...fields,
  };
}

const jobs = (count: number) => Array.from({ length: count }, (_, index) => job(index + 1));

type Request = { model: string; state: string; questions: Record<string, { type: string; instructions: string }> };

/** Answers in the format of the real model, or throws like the real binding. */
function fakeAi(answers: Record<string, unknown> | Error) {
  const requests: Request[] = [];
  const run = vi.fn(async (_model: string, inputs: Record<string, unknown>) => {
    requests.push(inputs as Request);
    if (answers instanceof Error) throw answers;
    return { model: "clef-flash", answers, usage: { input_tokens: 10_000, output_tokens: 0 } };
  });
  return { models: workersAi({ run }, IDS), requests };
}

const yes = (noul: number) => ({ type: "noul", noul });

afterEach(() => void vi.restoreAllMocks());

it("splits the vacancies that are not skipped into batches of 64", () => {
  const batches = splitIntoBatches(jobs(132), new Set([1, 2]));

  expect(batches.map((batch) => batch.length)).toEqual([64, 64, 2]);
  expect(batches[0]?.[0]?.id).toBe(3);
  expect(splitIntoBatches([], new Set())).toEqual([]);
  expect(splitIntoBatches(jobs(2), new Set([1, 2]))).toEqual([]);
});

it("ranks a batch with one request and counts its neurons", async () => {
  const { models, requests } = fakeAi({ 1: yes(0.2), 2: yes(0.9) });

  expect(await rankBatch(models, RESUME, [job(1), job(2, { department: "", locations: [], workFormat: "" })])).toEqual({
    status: "ok",
    value: [
      { id: 1, probability: 0.2 },
      { id: 2, probability: 0.9 },
    ],
    neurons: expect.closeTo(34.55),
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.model).toBe(MODELS.ranking.selector);
  expect(requests[0]?.state).toContain(RESUME);
  expect(requests[0]?.questions["1"]).toEqual({
    type: "noul",
    instructions: expect.stringContaining(
      "Title: Engineer 1\nDepartment: Engineering\nLocations: Lisbon, Portugal; London, UK\nWork format: Hybrid",
    ),
  });
  expect(requests[0]?.questions["2"]?.instructions).toMatch(/Title: Engineer 2$/);
});

it("passes a wish to the model together with the resume", async () => {
  const { models, requests } = fakeAi({ 1: yes(0.9) });

  await rankBatch(models, RESUME, [job(1)], "I want Go");
  await rankBatch(models, RESUME, [job(1)]);

  expect(requests[0]?.state).toContain("I want Go");
  expect(requests[0]?.state).toContain(RESUME);
  expect(requests[0]?.questions["1"]?.instructions).not.toBe(requests[1]?.questions["1"]?.instructions);
});

it("cuts a long wish and keeps the request valid Unicode", async () => {
  const { models, requests } = fakeAi({ 1: yes(0.9) });

  // The cut goes through the middle of an emoji, and the real model rejects half an emoji.
  await rankBatch(models, RESUME, [job(1)], `a${"🚀".repeat(MAX_MESSAGE_CHARS)}`);

  const state = requests[0]?.state ?? "";
  expect(state.isWellFormed()).toBe(true);
  expect(state.length).toBeLessThan(MAX_MESSAGE_CHARS + 100);
  expect(state).toContain(RESUME);
});

it("keeps the rest of the batch if some vacancies have no valid answer", async () => {
  const { models } = fakeAi({ 1: yes(0.7), 3: { type: "noul" }, 4: yes(7) });

  expect(await rankBatch(models, RESUME, jobs(4))).toMatchObject({
    status: "ok",
    value: [{ id: 1, probability: 0.7 }],
  });
});

it.each([
  ["quota", "3036: You have used up your daily free allocation of 10,000 neurons."],
  ["quota", "4006: AiError: you have used up your daily free allocation of 10,000 neurons."],
  ["busy", "3040: Capacity temporarily exceeded, please try again."],
])("returns %s for the Workers AI code", async (status, message) => {
  const { models } = fakeAi(new Error(message));

  expect(await rankBatch(models, RESUME, [job(1)])).toEqual({ status });
});

it.each([
  ["another code", `3030: Request body failed validation, see 3040: ${RESUME}`, "3030"],
  ["no code", `Network connection lost: ${RESUME}`, "no code"],
])("throws and logs a model failure with %s, without the original message", async (_, message, expected) => {
  const logError = vi.spyOn(console, "error").mockImplementation(() => {});
  const { models } = fakeAi(new Error(message));

  await expect(rankBatch(models, RESUME, [job(1)])).rejects.toThrow(
    new Error(`Workers AI call failed: ${expected}`),
  );
  expect(logError.mock.calls).toEqual([[`Workers AI call failed: ${expected}`]]);
});

it("throws on a response in an unknown format", async () => {
  const models = workersAi({ run: async () => ({ response: "Hello" }) }, IDS);

  await expect(rankBatch(models, RESUME, [job(1)])).rejects.toThrow();
});

describe("with a chat model", () => {
  const CHAT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
  type ChatRequest = {
    messages: { role: string; content: string }[];
    response_format: { json_schema: { schema: { properties: Record<string, unknown>; required: string[] } } };
  };

  /** Gives the answer in the format of the real model, or throws like the real binding. */
  function fakeChat(answer: string | null | Error) {
    const run = vi.fn(async (_model: string, _inputs: Record<string, unknown>) => {
      if (answer instanceof Error) throw answer;
      return { choices: [{ message: { content: answer } }], usage: { neurons: 12.5 } };
    });
    const request = () => run.mock.lastCall?.[1] as ChatRequest;
    return { models: workersAi({ run }, { ...IDS, ranking: CHAT_MODEL }), run, request };
  }

  it("turns the ratings of the numbered vacancies into probabilities under their IDs", async () => {
    const { models, run, request } = fakeChat('{"1":3,"2":10,"3":0}');

    expect(await rankBatch(models, RESUME, [job(20), job(500), job(900)])).toEqual({
      status: "ok",
      value: [
        { id: 20, probability: 0.3 },
        { id: 500, probability: 1 },
        { id: 900, probability: 0 },
      ],
      neurons: 12.5,
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(CHAT_MODEL, expect.anything());
    const input = request().messages.at(-1)?.content;
    expect(input).toContain(RESUME);
    expect(input).toMatch(/1\.\nTitle: Engineer 20\n[^]*2\.\nTitle: Engineer 500\n[^]*3\.\nTitle: Engineer 900\n/);
    const { schema } = request().response_format.json_schema;
    expect(schema.required).toEqual(["1", "2", "3"]);
    expect(schema.properties["1"]).toEqual({ type: "integer", minimum: 0, maximum: 10 });
  });

  it("states the question once and passes the wish", async () => {
    const { models, request } = fakeChat('{"1":3,"2":10}');

    await rankBatch(models, RESUME, jobs(2), "I want Go");

    const text = request().messages.map(({ content }) => content).join("\n");
    expect(text.split("Is this vacancy a good match")).toHaveLength(2);
    expect(text.split("I want Go")).toHaveLength(2);
  });

  it("leaves only the vacancies without a valid rating unranked", async () => {
    const { models } = fakeChat('```json\n{"1":7,"3":11,"4":"8","5":2.5,"6":null,"7":9}\n```');

    expect(await rankBatch(models, RESUME, jobs(6))).toMatchObject({ status: "ok", value: [{ id: 1, probability: 0.7 }] });
  });

  it.each([
    ["quotes the resume", `Sorry, {${RESUME}}`],
    ["is cut", '{"1":7,"2":'],
    ["is empty", null],
  ])("throws when the answer is not JSON and %s, without its text", async (_, answer) => {
    const { models } = fakeChat(answer);

    await expect(rankBatch(models, RESUME, jobs(2))).rejects.toThrow(new Error("The model did not answer with JSON"));
  });

  it.each([
    ["quota", "3036: You have used up your daily free allocation of 10,000 neurons."],
    ["busy", "3040: Capacity temporarily exceeded, please try again."],
  ])("returns %s for the Workers AI code", async (status, message) => {
    expect(await rankBatch(fakeChat(new Error(message)).models, RESUME, jobs(1))).toEqual({ status });
  });
});

it("picks the best unevaluated vacancies from the threshold up", () => {
  const ranking = [
    { id: 1, probability: 0.49 },
    { id: 2, probability: 0.5 },
    { id: 3, probability: 0.9 },
    { id: 4, probability: 0.95 },
  ];
  expect(pickCandidates(ranking, new Set([4]), 20)).toEqual([3, 2]);
  expect(pickCandidates([], new Set(), 20)).toEqual([]);

  const many = Array.from({ length: 30 }, (_, id) => ({ id, probability: 0.6 + id / 100 }));
  const picked = pickCandidates(many, new Set(), 20);
  expect(picked).toHaveLength(20);
  expect(picked[0]).toBe(29);
});
