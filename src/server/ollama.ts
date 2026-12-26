import { OLLAMA_PREFIX } from "./config";

const URL = "http://localhost:11434/v1/chat/completions";

/**
 * For local development: replaces the binding of Workers AI with Ollama, which spends no neurons. Only `run` works.
 * An answer in the chat comes in one piece and not as a stream.
 */
export function withOllama(): Ai {
  async function run(model: string, inputs: Record<string, unknown>, options?: AiOptions) {
    const response = await fetch(URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...inputs,
        model: model.slice(OLLAMA_PREFIX.length),
        reasoning_effort: "none",
        // Ollama ignores `tool_choice`, so a model that must not call tools does not get them.
        tools: inputs.tool_choice === "none" ? undefined : inputs.tools,
      }),
      signal: options?.signal,
    });
    // Only the status: the body may quote the resume. 404 means that the model is not pulled.
    if (!response.ok) console.error(`Ollama answered ${response.status}`);
    // Without this field a call in the chat would count as the whole estimate.
    const body = (await response.text()).replaceAll('"usage":{', '"usage":{"neurons":0,');
    if (options?.returnRawResponse) return new Response(body, response);
    if (!response.ok) throw new Error("Ollama call failed");
    return JSON.parse(body);
  }
  return { run } as unknown as Ai;
}
