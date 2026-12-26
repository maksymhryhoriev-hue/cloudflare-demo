# Hardening, fully local models, live progress

## Overview
- Fix what the security audit and the architecture review of commit `84b92ab` found.
- Let a local model do the selection too, so that development does not depend on the daily neurons.
- Show the user what the search is doing: today they see one line for the whole ranking and cannot tell work from a halt.

There are no sessions to keep: tables and messages may change without a migration.

## Context (from discovery)
- `src/server/session-agent.ts`: `deleteSession`, `eraseSession`, `reserve`, `onChatMessage`, `broadcastSearch`.
- `src/server/index.ts`: routes, `authorize`, `readJson`, `readBody`. `src/server/resume.ts`: `toMarkdown`.
- `src/server/ai.ts`: `askYesNo` speaks only the format of clef. `src/server/ollama.ts`: `withOllama`.
- `src/server/search-data.ts`: tables and `readSearchState`. `src/shared/api.ts`: types of the client and the server.
- `src/client/components/Matches.tsx`, `Results.tsx`: every message of the server causes a new request for the results.

## Development Approach
- **testing approach**: Regular (code, then tests). A bug fix starts with a test that fails without it.
- One task at a time, by one agent. The lead reviews the diff before the next task.
- Tests, typecheck and build must pass before the next task. No task uses neurons.
- The code stays as simple as possible: a fix that needs a new layer is reported, not built.

## Progress Tracking
- `[x]` done, ➕ new, ⚠️ problem. Only the lead edits this file.

## Technical Details

### Budget when a session is deleted
`eraseSession` settles a running search with the neurons known at that moment, but the calls in flight are still being
paid for (audit: 450 spent, 0 counted). Remove this call. A finished search is already settled, and an interrupted one stays
at its estimate. Then only the search IDs are needed there, not the neurons.
The price: a deletion during a search counts 1,400 neurons and not the 300-600 really spent. This is accepted, because the
budget must never count less than was spent.

### Refused chat messages
The SDK stores what the client sends before it calls `onChatMessage`. A refusal keeps it: 130 messages of 1 MB made a
130 MB database, without a resume and without a model call. The client sends its whole history with every message, so one
request can carry many new messages: deleting only the last one is not enough.

Required result: a changed client cannot grow the stored history without a limit, whatever it sends and whether it is
refused or not. A user message that no normal page can send (empty, too long, large metadata or files) is deleted as soon
as the SDK stores it, and the number of stored messages is limited. A normal history stays as it is.

⚠️ The first version of this plan required that no refused message is stored. That needed a new column and three methods for
no gain: a refused message of a normal size is harmless, belongs to the session of its author and is trimmed later. It stays
an accepted limitation.

### Session limits
A search is counted in `usage` and stored in `search`. Add `day` to `search` and count its rows: a start that is
refused or fails already deletes its row. `usage` then holds only messages. The parallel cases must stay correct: the
check and the insert have no `await` between them.

### Routes
Public routes first (`health`, `session`, `login`), then one `authorize`, then the private ones. An unknown `/api` path
without a session answers 401 and not 404.

### Security headers
Static files are served without the Worker, so the headers go to `public/_headers`: `Content-Security-Policy` (only own
sources, `frame-ancestors 'none'`, `base-uri 'none'`, `object-src 'none'`), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`. The page needs its WebSocket. The dev server must still work, with hot reload: React adds an
inline script there, and the plugin may apply `_headers` in development too.

### Selection by any chat model
- `askYesNo(state, question, items)`: the question is the same for all items, so it becomes one parameter.
- For clef (`@cf/cloudflare/clef...`) the request stays exactly as now: every question is `question + "\n" + item`.
- For any other model: one chat request with the numbered items (1, 2, 3... and not the job IDs: shorter answers) and a
  JSON schema that requires a rating from 0 to 10 for every number. Probability = rating / 10. Validated with zod.
  Measured with local Gemma on 256 real vacancies: all answers valid, 20 s and 570 output tokens per batch of 64, 9 of 256
  rated 5 or more, all of them software roles or close to them.
- `resolveModelIds` replaces all three IDs. `withOllama` then gets no other model, so its way to Workers AI is removed.
- Output limit and temperature of this request are in `MODELS.ranking`. The temperature is not 0, for the same reason as in the
  evaluation: a repeated step must be able to get another answer.
- Ollama works on one request at a time: ranking runs with concurrency 1 too.
- The PDF conversion still calls Cloudflare. Pasted text does not.

### Live progress
```ts
export interface SearchState {
  status: "running" | "done" | "stopped";
  stage: "loading" | "ranking" | "evaluating";
  /** Vacancies of the current stage. 0 of 0 until their number is known. */
  done: number;
  total: number;
  /** The AI model is busy and the step will be repeated. */
  isRetrying: boolean;
  message: string;
}
/** WebSocket message: sent to a new connection and every time something changes. */
export type ResultsMessage = { type: "results" } & ResultsResponse;
```
- `search` stores `stage`, `total` and the retry mark. `done` is counted from `ranking` and `evaluations`, for a search with
  a wish by its own probability. The batches of the previous search must not count while the list is loading.
- The retry mark is set when a model is busy, and removed by the next step that succeeds and when the search ends.
- Sent when the search starts, when the list is loaded, after every ranked batch, when the vacancies are picked, after
  every evaluation, when a model is busy, and at the end.
- The client shows what it receives and does not ask for the results again. A new connection gets the current state from
  `onConnect`, on the same socket, so an old answer cannot replace a newer one.
- `GET /api/results` stays for the first load. A failed connection still makes one request: it finds out that the
  token has expired.
- Texts: "Loading the vacancy list…", "Ranking the vacancies: 192 of 542", "Evaluating the best ones: 5 of 20",
  "The AI model is busy, trying again…". The progress bar follows `done` and `total`. After the end: "Evaluated 20 of 20
  vacancies.", or "Ranked 192 of 542 vacancies." if it stopped earlier, together with `message`.
- Accepted: if a Workflow dies without calling the agent, an open page shows the last state until it is reloaded.

## Implementation Steps

### Task 1: Security fixes
**Files:** `src/server/session-agent.ts`, `search-data.ts`, `index.ts`, `resume.ts`, `public/_headers`, tests

- [x] deleting a session leaves an interrupted search at its estimate; change the assertion in `test/search.test.ts`
- [x] the stored history is bounded, see Technical Details; tests for one long message, many new messages in one request,
      and a session without a resume
- [x] `readJson` reads at most 4 KB, with the existing `readBody`
- [x] `toMarkdown` with `pdf.images.convert: false`: the docs do not say whether images in a PDF use a model
- [x] `public/_headers`; check the headers and the page in the dev server and in the build output
- [x] tests, typecheck, build

### Task 2: Simplification and stricter TypeScript
**Files:** `src/server/index.ts`, `session-agent.ts`, `search-data.ts`, `tsconfig.json`, `.gitattributes`, tests

- [x] one `authorize` for all private routes
- [x] count searches by the `search` table; remove `kind` and what is no longer needed; merge tests that repeat each other
- [x] turn on `noImplicitOverride`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`
- [x] delete `.gitattributes` (two Maven rules)
- [x] tests, typecheck, build

### Task 3: Selection by a local model
**Files:** `src/server/ai.ts`, `rank.ts`, `config.ts`, `ollama.ts`, `search-workflow.ts`, `.dev.vars.example`, tests

- [x] `askYesNo(state, question, items)`, the request to clef does not change
- [x] the same through a chat model; tests: ratings become probabilities under the right IDs, a missing or invalid
      rating leaves the vacancy unranked, neurons come from `usage`
- [x] `resolveModelIds` replaces all three models, simpler `withOllama`, concurrency 1 for the ranking
- [x] tests, typecheck, build

### Task 4: Live progress
**Files:** `src/shared/api.ts`, `src/server/session-agent.ts`, `search-data.ts`, `src/client/components/Matches.tsx`,
`Results.tsx`, tests

- [x] `SearchState` with stage, progress and retry mark
- [x] send the results and the state over the WebSocket, also to a new connection
- [x] the client shows them without new requests; remove `isLoading` and `isStale`
- [x] tests: every stage, the busy mark appears and disappears, a new connection gets the state, an expired token still
      leads to the login screen
- [x] tests, typecheck, build
- [x] found on the way: `.dev.vars` filled only secrets, so `OLLAMA_MODEL` and `VACANCIES_PER_SEARCH` in it were ignored.
      `vite.config.ts` now loads the file for the dev server only, a build does not see it

### Task 5: Verify acceptance criteria (lead)
- [x] requests to Workers AI in production are the same as in `84b92ab`
- [x] a full search with 20 vacancies on local Gemma in the browser: progress, results, chat, deletion during the search
- [x] CPU of the Workflow: cannot be measured locally, the local traces always say 0. Cloudflare lists the 10 ms per step.
      Moved to the checks after the deployment in `20261225-job-match-agent.md`
- [x] the page with the new headers has no errors in the console

### Task 6: Update documentation
- [x] `docs/architecture.md`: the changes above; remove "(draft)" and the finished notes at the end
- [x] `README.md`: the local run without neurons
- [x] `docs/todo.md`: before a chat model on Workers AI replaces clef in production, count the neurons of an answer that is
      not valid JSON (now the step throws and they are lost). Clef and Ollama are not affected
- [x] move this plan to `docs/plans/completed/` (lead)

## Post-Completion
**Deployment** (after the user's confirmation, when the neurons are back): `npm run deploy`, then the open checks of Task 14 in
`20261225-job-match-agent.md`. Test sessions of the old version stop working.
