import { expect, it, vi } from "vitest";
import { workersAi } from "../src/server/ai";
import { resolveModelIds } from "../src/server/config";
import { evaluateVacancy, removeCompanyText } from "../src/server/evaluate";
import type { Requirement } from "../src/server/score";

const RESUME = "Jane Example. Built a billing service in Go. Technologies: Go, Rust";
const IDS = resolveModelIds({ OLLAMA_MODEL: "" });
const VACANCY = { title: "Engineer, Japanese Speaker", description: "Requirements\n- Go\n- Rust" };

const go: Requirement = { text: "Go", importance: "required", match: "yes", evidence: "Built a billing service in Go" };
const rust: Requirement = { text: "Rust", importance: "nice", match: "yes", evidence: "Wrote a compiler in Rust" };
const VALID = JSON.stringify({ requirements: [go, rust] });
const INVALID = '{"requirements":[{"text":"Go"';

type Request = { messages: { role: string; content: string }[] };

/** Gives the answers one by one in the format of the real model, or throws like the real binding. */
function fakeAi(...answers: (string | null | Error)[]) {
  const requests: Request[] = [];
  const run = vi.fn(async (_model: string, inputs: Record<string, unknown>) => {
    requests.push(inputs as Request);
    const answer = answers[requests.length - 1];
    if (answer === undefined) throw new Error("Unexpected request");
    if (answer instanceof Error) throw answer;
    return {
      choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1_000, completion_tokens: 300, neurons: 18.5 },
    };
  });
  return { models: workersAi({ run }, IDS), requests };
}

const quota = new Error("3036: You have used up your daily free allocation of 10,000 neurons.");
const busy = new Error("3040: Capacity temporarily exceeded, please try again.");

it("evaluates a vacancy with one request and checks the quotes", async () => {
  const { models, requests } = fakeAi(VALID);

  expect(await evaluateVacancy(models, RESUME, VACANCY)).toEqual({
    status: "ok",
    score: 83,
    requirements: [go, { ...rust, match: "partial", evidence: "" }],
    neurons: 18.5,
  });
  expect(requests).toHaveLength(1);
  const input = requests[0]?.messages.at(-1)?.content;
  expect(input).toContain(RESUME);
  expect(input).toContain(VACANCY.title);
  expect(input).toContain(VACANCY.description);
});

it.each([
  ["malformed", INVALID],
  ["empty", null],
])("asks once more after a(n) %s answer and counts both requests", async (_, answer) => {
  const { models, requests } = fakeAi(answer, VALID);

  expect(await evaluateVacancy(models, RESUME, VACANCY)).toMatchObject({ status: "ok", score: 83, neurons: 37 });
  expect(requests).toHaveLength(2);
});

it("fails after two invalid answers and counts both requests", async () => {
  const { models, requests } = fakeAi(INVALID, INVALID);

  expect(await evaluateVacancy(models, RESUME, VACANCY)).toEqual({ status: "failed", neurons: 37 });
  expect(requests).toHaveLength(2);
});

it.each([
  ["quota", quota],
  ["busy", busy],
])("passes on %s with the neurons already spent", async (status, error) => {
  expect(await evaluateVacancy(fakeAi(error).models, RESUME, VACANCY)).toEqual({ status, neurons: 0 });
  expect(await evaluateVacancy(fakeAi(INVALID, error).models, RESUME, VACANCY)).toEqual({ status, neurons: 18.5 });
});

it("throws on another model failure, without the original message", async () => {
  const { models } = fakeAi(new Error(`3030: Request body failed validation: ${RESUME}`));

  await expect(evaluateVacancy(models, RESUME, VACANCY)).rejects.toThrow(new Error("Workers AI call failed: 3030"));
});

it("throws on a response in an unknown format", async () => {
  const models = workersAi({ run: async () => ({ response: "Hello" }) }, IDS);

  await expect(evaluateVacancy(models, RESUME, VACANCY)).rejects.toThrow();
});

it("removes the common company text and keeps the rest", () => {
  const mission =
    "At Cloudflare, we are on a mission to help build a better Internet. Today the company runs one of the largest networks.";
  const culture = "At Cloudflare, we’re not looking for people who wait for a polished roadmap; we’re looking for builders.";
  const intro = `About Us\n${mission}\n${culture}`;
  // Vacancy 8420352 has the introduction twice.
  const role = "At Cloudflare, we are on a mission to help build a better Internet. This engineer needs Go.\nRequirements\n- Compensation tools";

  const text = removeCompanyText(
    `${intro}\nLocations: Lisbon\n- ${intro}\n${role}\nCompensation\n- €1\nWhat Makes Cloudflare Special?\nGalileo`,
  );
  expect(text).toBe(`About Us\nLocations: Lisbon\n- About Us\n${role}`);
  expect(removeCompanyText(`${role}\nWhat Makes Cloudflare Special?\nProject Galileo`)).toBe(role);
  expect(removeCompanyText(role)).toBe(role);
});
