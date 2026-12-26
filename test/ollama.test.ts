import { streamText } from "ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workersAi, workersAiChat } from "../src/server/ai";
import { MODELS, resolveModelIds } from "../src/server/config";
import { withOllama } from "../src/server/ollama";

const ollama = vi.fn<(body: Record<string, unknown>) => Response>();
const ai = withOllama();
const ids = resolveModelIds({ OLLAMA_MODEL: "gemma4:26b" });

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => ollama(JSON.parse(String(init?.body))));
});

afterEach(() => {
  vi.restoreAllMocks();
  ollama.mockReset();
});

it("replaces all models only when a local model is set", () => {
  const { ranking, evaluation, chat } = MODELS;

  expect(resolveModelIds({ OLLAMA_MODEL: "" })).toEqual({ ranking: ranking.id, evaluation: evaluation.id, chat: chat.id });
  const local = "ollama/gemma4:26b";
  expect(ids).toEqual({ ranking: local, evaluation: local, chat: local });
});

it("evaluates with the local model and spends no neurons", async () => {
  ollama.mockReturnValue(new Response('{"choices":[{"message":{"content":"{}"}}],"usage":{"total_tokens":9}}'));

  expect(await workersAi(ai, ids).evaluate("Rules", "Resume")).toEqual({ status: "ok", value: "{}", neurons: 0 });
  expect(ollama.mock.lastCall?.[0]).toMatchObject({ model: "gemma4:26b", reasoning_effort: "none" });
});

it("selects with the local model and spends no neurons", async () => {
  ollama.mockReturnValue(new Response('{"choices":[{"message":{"content":"{\\"1\\":9}"}}],"usage":{"total_tokens":9}}'));

  expect(await workersAi(ai, ids).askYesNo("Resume", "Fits?", { 700: "Engineer" })).toEqual({
    status: "ok",
    value: { 700: 0.9 },
    neurons: 0,
  });
  expect(ollama.mock.lastCall?.[0]).toMatchObject({ model: "gemma4:26b", reasoning_effort: "none" });
});

it("answers in the chat with the local model", async () => {
  const chunk = { choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: "stop" }] };
  ollama.mockImplementation(
    () =>
      new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  );

  expect(await streamText({ model: workersAiChat(ai, ids), prompt: "Hi" }).text).toBe("Hello");
  expect(ollama.mock.lastCall?.[0]).toMatchObject({ model: "gemma4:26b" });
});

it("returns the raw response to the chat, and hides the tools that must not be called", async () => {
  ollama.mockImplementation(() => new Response('data: {"usage":{"total_tokens":9}}'));
  const inputs = { messages: [], tools: ["tool"], tool_choice: "none" };

  const response: unknown = await ai.run("ollama/hf.co/a/b", inputs, { returnRawResponse: true });

  // The types of the binding know about a raw response only when the model ID is a literal.
  expect(await (response as Response).text()).toBe('data: {"usage":{"neurons":0,"total_tokens":9}}');
  expect(ollama.mock.lastCall?.[0]).toMatchObject({ model: "hf.co/a/b" });
  expect(ollama.mock.lastCall?.[0]).not.toHaveProperty("tools");
});

it("logs only the status of an error answer, for the evaluation and the chat", async () => {
  const log = vi.spyOn(console, "error").mockReturnValue();
  ollama.mockImplementation(() => new Response("Resume", { status: 404 }));

  await expect(workersAi(ai, ids).evaluate("Rules", "Resume")).rejects.toThrow("Workers AI call failed");
  expect(log.mock.calls).toEqual([["Ollama answered 404"], ["Workers AI call failed: no code"]]);

  log.mockClear();
  const response: unknown = await ai.run(ids.chat, {}, { returnRawResponse: true });
  expect((response as Response).status).toBe(404);
  expect(log.mock.calls).toEqual([["Ollama answered 404"]]);
});
