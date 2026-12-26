# One object for model settings, explicit local model

## Overview
- Keep the settings of each model in one object, `MODELS`, grouped by role: `ranking`, `evaluation`, `chat`.
- Make the replacement by a local model explicit: `resolveModelIds(env)` returns the IDs that will really be called.
  Today the code asks for Gemma and `withOllama` silently sends the request to another model.
- `withOllama` only chooses the transport from the model ID that it gets.
- No change in behavior in production: the chat request stays the same (checked with a fake binding). Locally it changes a
  little, see Technical Details.

## Context (from discovery)
- `src/server/config.ts`: three model ID constants, the price, output limits, temperature, batch size.
- `src/server/ai.ts`: `workersAi`, `workersAiChat`, the selector `"clef-flash"` and the evaluation temperature `0.2`
  are literals there.
- `src/server/ollama.ts`: compares the model ID with `RANKING_MODEL`.
- `src/server/session-agent.ts`: `models()`, `chatModel()`, the private `ai` getter.
- `src/server/chat.ts`: chat temperature and output limit. `src/server/rank.ts`: batch size.
- `src/server/search-workflow.ts` also reads `OLLAMA_MODEL` (one evaluation at a time). It stays unchanged: this is about
  the capacity of Ollama, not about the choice of model.
- Tests: `test/ollama.test.ts`, `test/evaluate.test.ts`, `test/rank.test.ts`.

## Development Approach
- **testing approach**: Regular (code, then tests).
- Complete each task fully before the next one, in small changes.
- Every task adds or updates tests for the code that it changes.
- `npm run typecheck` and `npm test` must pass before the next task.
- Update this plan when the scope changes.

## Testing Strategy
- Unit tests with Vitest. The project has no UI end-to-end tests.

## Progress Tracking
- Mark completed items with `[x]`, new tasks with ➕, blockers with ⚠️.

## Solution Overview
- `MODELS` is static and describes production. All settings (limits, temperature, price) are always read from it.
- Only the IDs depend on the environment. `resolveModelIds` is the one place that applies `OLLAMA_MODEL`, and it returns
  nothing but IDs, so there is no second source of settings.
- `workersAi` and `workersAiChat` take the IDs as a required parameter. A default value would hide the replacement
  again.
- A local model has the ID `ollama/<name>`. `withOllama` sends such IDs to Ollama without the prefix, and all other IDs
  to Workers AI. Only the first `ollama/` is removed: a name can have its own slashes (`hf.co/...`). The value of
  `OLLAMA_MODEL` does not change (`gemma4:26b`).
- The prefix is required: `createAI` checks the ID before it calls the binding and rejects `gemma4:26b`.
- The return type has a key for every role, so a new role in `MODELS` does not compile until `resolveModelIds` has it.

## Technical Details

```ts
export const MODELS = {
  ranking: { id: "@cf/cloudflare/clef-flash", selector: "clef-flash", neuronsPerInputToken: 3_455 / 1_000_000, maxQuestions: 64 },
  evaluation: { id: "@cf/google/gemma-4-26b-a4b-it", maxOutputTokens: 1_000, temperature: 0.2 },
  chat: { id: "@cf/google/gemma-4-26b-a4b-it", maxOutputTokens: 800, temperature: 0.2 },
};

export type ModelIds = Record<keyof typeof MODELS, string>;

/** The models that will really be called. */
export function resolveModelIds({ OLLAMA_MODEL }: { OLLAMA_MODEL: string }): ModelIds {
  const local = OLLAMA_MODEL && OLLAMA_PREFIX + OLLAMA_MODEL; // "ollama/", shared with `withOllama`
  return {
    ranking: MODELS.ranking.id,
    evaluation: local || MODELS.evaluation.id,
    chat: local || MODELS.chat.id,
  };
}
```

- Keep the comments about the price and about the evaluation temperature (why it is not 0) next to the values.
- The parameter is `{ OLLAMA_MODEL: string }` and not `Pick<Env, "OLLAMA_MODEL">`: the generated type of the variable is
  the empty string `""`, and a test with another value would not compile.
- The chat model is built with `createAI(...).languageModel(id, options)`, which accepts a `string`.
- With a local ID, `createAI` sends `max_completion_tokens` instead of `max_tokens`. Ollama respects both (checked), so
  `withOllama` needs no change for the answer limit.
- With a local ID, `createAI` drops `chat_template_kwargs` and writes a warning to the log. This is harmless:
  `withOllama` already sends `reasoning_effort: "none"`.
- An error of Ollama is hard to understand now: in the evaluation it becomes `Workers AI call failed: no code`.
  `withOllama` logs the status (`Ollama answered 404` means that the model is not pulled), for the chat too.
- `selector` is the `model` field that the input schema of clef requires (`clef` or `clef-flash`).
- `maxQuestions` is 64, the limit of clef for one request.
- `RANKING_MIN_PROBABILITY`, `MAX_TOOL_STEPS` and `*_RESERVED_NEURONS` stay separate: they belong to the application,
  not to a model.

## What Goes Where
- **Implementation Steps**: code, tests and documentation in this repository.
- **Post-Completion**: the manual check with a running Ollama and the deployment.

## Implementation Steps

### Task 1: Move the model settings into `MODELS`

**Files:**
- Modify: `src/server/config.ts`, `src/server/ai.ts`, `src/server/chat.ts`, `src/server/rank.ts`,
  `src/server/ollama.ts`
- Modify: `test/ollama.test.ts`, `test/rank.test.ts`

- [x] add `MODELS` to `config.ts`, remove the old model constants
- [x] use `MODELS` in `ai.ts`, including the selector and the evaluation temperature
- [x] use `MODELS` in `chat.ts`, `rank.ts` and `ollama.ts`
- [x] widen the model type of `AiRunner` to `string`, build the chat model with `languageModel(id, options)`
- [x] update `test/ollama.test.ts` to use `MODELS` (cast `response`: `ai.run` with a `string` ID
      returns `Record<string, unknown>`, so it goes through `unknown`)
- [x] check in `test/rank.test.ts` that the request has `model: MODELS.ranking.selector` (add `model` to the `Request`
      type). Keep the literal neuron assertion, it catches a wrong price
- [x] run `npm run typecheck` and `npm test` - must pass before task 2

### Task 2: Resolve the models from the environment

**Files:**
- Modify: `src/server/config.ts`, `src/server/ai.ts`, `src/server/ollama.ts`, `src/server/session-agent.ts`
- Modify: `test/ollama.test.ts`, `test/evaluate.test.ts`, `test/rank.test.ts`

- [x] add `ModelIds` and `resolveModelIds(env)`: with `OLLAMA_MODEL` it replaces the IDs of `evaluation` and `chat` only,
      with `ollama/<name>`
- [x] pass the IDs to `workersAi(ai, ids)` and `workersAiChat(binding, ids)`
- [x] in `session-agent.ts` pass `resolveModelIds(this.env)` in `models()` and `chatModel()`; the `ai` getter
      still wraps the binding only when `OLLAMA_MODEL` is set: `OLLAMA_MODEL ? withOllama(AI) : AI`
- [x] in `withOllama(ai)` remove the `ollamaModel` parameter, route by the `ollama/` prefix and remove its first
      occurrence, log the status of an error answer, update the comment
- [x] test `resolveModelIds` in `test/ollama.test.ts`: an empty `OLLAMA_MODEL` gives the IDs of `MODELS`; a set one replaces
      evaluation and chat and keeps ranking
- [x] update tests: `ollama/` IDs go to Ollama without the prefix (also `ollama/hf.co/a/b`), other IDs go to Workers AI
- [x] add a test of the local chat: `streamText` with `workersAiChat(withOllama(ai), resolveModelIds(...))` and a mocked
      `fetch`; check the text and `model: "gemma4:26b"` in the request
- [x] add a test that an evaluation fails when Ollama answers 404, and that the log has `Ollama answered 404`
- [x] run `npm run typecheck` and `npm test` - must pass before task 3

### Task 3: Verify acceptance criteria
- [x] `git grep -E "RANKING_MODEL|EVALUATION_MODEL|CHAT_MODEL"` finds nothing in `src` and `test`
- [x] no model ID or selector is a literal outside `config.ts` in `src`
- [x] run `npm run typecheck`, `npm test` and `npm run build`

### Task 4: Update documentation
- [x] update the line about `OLLAMA_MODEL` in `docs/architecture.md`, describe the `ollama/` prefix
- [x] create `docs/plans/completed/` and move this plan to `docs/plans/completed/`

## Post-Completion

Do this plan before the check with 20 vacancies in `20261225-job-match-agent.md` (Task 14): that check costs 600-1,000
neurons and should run once, on the final code.

**Manual verification**:
- with `OLLAMA_MODEL` and `VACANCIES_PER_SEARCH=2` set, run one search and one chat message: evaluation and chat go to
  Ollama, selection goes to Workers AI (about 270 neurons).

**Deployment** (after the user's confirmation, about 320 neurons):
- `VACANCIES_PER_SEARCH=2 npm run deploy`
- on the deployed application run one search and send one chat message, then check the logs for errors.
