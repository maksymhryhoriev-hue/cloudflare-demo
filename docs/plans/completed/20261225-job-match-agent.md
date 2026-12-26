# Cloudflare job-matching agent

## Overview
- A web application on Cloudflare: the user uploads a resume, gets the top 10 Cloudflare vacancies
  with a 0-100 score and gaps, and asks questions in a chat.
- This is an assignment for Cloudflare: LLM, coordination (Workflows, Durable Objects), chat, memory.
- The full behaviour is described in `docs/architecture.md`. The plan follows it.

## Context (from discovery)
- The repository has no code yet: the TypeScript project is created from scratch.
- Node 26, npm 11. A `workers.dev` subdomain is registered, `cf auth login` is done.
- Verified by experiment: `toMarkdown` on a PDF, `clef-flash` selection, `gemma-4` evaluation and tool calls.
- Not verified: Agents SDK + tools + own cookie route together, CPU limits on the Free plan,
  Rate Limiting binding on the Free plan, `response_format` with `gemma-4`.
- Packages as of 2026-12-25: `agents` 0.38, `@cloudflare/ai-chat` 0.13, `ai` 7, `@ai-sdk/provider` 4 (4.0.22+),
  `zod` 4, `vitest` 4.1+/5, `@cloudflare/vitest-plugin` 1.13, `react` 19, `vite` 8.
  `workers-ai-provider` is deprecated, `createAI` from `agents/models/ai-sdk` replaces it.
  `@cloudflare/vite-plugin` 2.x with `cloudflare.config.ts` and the `cf` CLI.

## Development Approach
- **testing approach**: Regular (code first, then tests)
- a task is finished completely before moving to the next; changes are small and about one thing
- **every task includes tests** for new and changed code: success and errors
- **all tests pass before the next task starts**: `npm test && npm run typecheck`
- this file is updated when the scope changes
- code, comments, UI and README are in English (the reviewer reads them)

## Testing Strategy
- **unit**: pure logic (score, response parsing, selection, passwords, limits).
- **integration**: Durable Object and Worker inside `workerd` through `@cloudflare/vitest-plugin`.
  Workers AI and Greenhouse are always replaced in tests: tests spend no neurons and do not touch the network.
- **UI**: component tests (Testing Library, jsdom). No E2E framework, the end-to-end check is manual.

## Progress Tracking
- completed items are marked `[x]` immediately
- new tasks get the ➕ prefix, blockers ⚠️

## Solution Overview
- The Worker serves static files and routes a request by cookie to the Durable Object of its session.
- `SessionAgent` (one per session) holds all state and makes all model calls.
- `SearchWorkflow` extends `AgentWorkflow` and only defines the order of steps and retries. A step calls an agent
  method and gets back an ID and a status, so the resume and quotes never enter the Workflow history.
- `Limits` (one per application) keeps the daily neuron budget: reserve an estimate, then settle by actual usage.
- Models are connected through an interface, to replace them in tests and change them in the config.
- The model interface is small (2-3 functions). In integration tests `SessionAgent` takes it from
  an overridable method.

## Technical Details

### Structure
```
src/server/  index.ts config.ts ai.ts auth.ts limits.ts session-agent.ts search-workflow.ts
             search-data.ts refusals.ts ollama.ts jobs.ts rank.ts evaluate.ts score.ts resume.ts chat.ts
src/client/  main.tsx App.tsx api.ts components/
src/shared/  api.ts (types of the HTTP and WebSocket messages)
test/        one file per module
```

### Session state (SQLite inside the Durable Object)
- `meta`: password salt and hash, failed login counter, last activity time. No row means the session does not exist
- `tokens`: token hash, expiry (several rows: one per login)
- `counted_messages`: one row per counted message: `request_id`, `day`. Searches are counted from `search`
- `resume`: cleaned text
- `ranking`: `job_id`, `title`, `url`, `department`, `locations`, `work_format`, `batch_no`, `probability`,
  `wish_probability` (reset at the start of a search with a wish)
- `evaluations`: `job_id`, `title`, `url`, `locations`, `score`, `requirements` (JSON),
  `status` (`ok` | `failed`), `search_no`, `closed`
- `search`: number, Workflow instance ID (also the reservation ID), day, status, stage, total, busy mark, message,
  neurons spent, wish from the chat. The progress is counted from `ranking` and `evaluations`

### HTTP API
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/session` | create a session (password), set the cookie, return a token |
| POST | `/api/login` | password, return a token |
| POST | `/api/resume` | PDF or text, start a search |
| POST | `/api/search` | next search |
| GET | `/api/results` | top 10 and search state |
| DELETE | `/api/session` | delete everything |
| WS | `/api/chat` | chat and progress |
| GET | `/api/chat/get-messages` | chat history (`useAgentChat` requests it itself) |

All paths except session creation and login require the token: in the `Authorization` header,
for WebSocket as the `token` query parameter (the browser does not allow setting a header).
The Worker first checks the HMAC signature of the cookie, without touching a Durable Object. Then it checks the token (by calling an agent method) before forwarding to the agent: `AIChatAgent` answers
`get-messages` before the user-defined `onRequest`. Uploading a resume again in the same session: 409.

### Constants (`config.ts`)
Selection `@cf/cloudflare/clef-flash`, evaluation and chat `@cf/google/gemma-4-26b-a4b-it`; threshold 0.5;
64 questions per request; 20 vacancies per search; 5 in parallel; top 10; session 2 searches and 20 messages
a day; application 9,000 neurons a day; reservation 1,400 per search and 200 per message; 5 login attempts;
TTL 7 days; chat message up to 2,000 characters, 10 messages of history; resume no longer than 10,000 characters, PDF up to 2 MB; token 12 hours; login block 15 minutes;
PBKDF2 100,000 iterations; up to 4 tool steps per message.

### Failures and retries
- Only `ok` evaluations are excluded from selection; `failed` ones get into the next search again.
- Before a model call, check whether an evaluation is already stored (a step retry does not pay twice).
- Agent methods return a status and do not throw for expected cases: `ok`, `failed`, `busy`, `quota`, `gone`.
  Error classes are not relied on across RPC.
- Workers AI code `3040` (no capacity) gives `busy`: the step throws and is retried. Code `3036` (daily quota) gives
  `quota`: the whole search stops with a clear message. Both are HTTP 429, so the internal code is checked.
- Workflow step `retries` are set explicitly: 3 retries, exponential delay from 10 s. They serve `busy` and network
  errors. When they run out, the vacancy is `failed` and the search goes on.
- Invalid JSON twice gives `failed` without a step retry.
- The Workflow gets no own parameters: steps identify the search by the instance ID. `runWorkflow()` adds the agent name.
- `onWorkflowError` is best-effort. If a search is marked running, `getWorkflowStatus()` is checked before refusing
  a new one; a dead search is closed.
- If the Workflow did not start, both reservations (session and neurons) are returned. Otherwise neurons are settled
  by actual usage when the search ends, stops or is found dead.

## Assumptions to Verify
Not proven yet. Mark `[x]` and write the result next to the item when its task is done.

- [x] **Task 2a**: CPU use fits the Free plan (Worker request, PBKDF2 in the Durable Object, Workflow step).
      Result: up to 2 ms in the Worker and 4 ms in the Workflow (the limit is 10 ms), up to 77 ms in the Durable Object
      (its limit is 30 s). No request was stopped
- [x] **Task 2a**: the Rate Limiting binding works on the Free plan. Result: with a limit of 3, requests 5-15 got 429
- [x] **Task 5**: the 0.5 threshold still holds with the department in the question. Result: 35 of 542 pass (36 without
      the department), 18 of the top 20 are the same, Sales and Marketing roles drop out. 273.8 neurons, 4.2 s
- [x] **Task 9**: `gemma-4` reliably follows `response_format: json_schema`. Result: 21 of 21 answers valid on the first
      attempt; the zod check and one retry stay. About 17 neurons and 5 s per vacancy
- [x] **Task 14**: real neuron use matches the estimates (search 620-1,000, message 45-95).
      Result: 590 for a search with 20 vacancies and a short resume, 37 for a message, 68-73 with a tool call.
      The reservations (1,400 and 200) stay, the calculation in `docs/architecture.md` has the new numbers

## What Goes Where
- **Implementation Steps**: code, tests, documentation, deployment.
- **Post-Completion**: manual check and assignment submission.

## Implementation Steps

### Task 1: Project skeleton

**Files:**
- Create: `package.json`, `tsconfig.json`, `cloudflare.config.ts`, `vite.config.ts`, `vitest.config.ts`
- Create: `src/server/index.ts`, `src/server/config.ts`, `src/client/main.tsx`, `index.html`, `test/index.test.ts`
- Modify: `.gitignore`

- [x] create a React + Vite + Worker project with a Workers AI binding and static file serving
- [x] replace the rules in `.gitignore` with Node ones, add `.cloudflare/`, `.dev.vars`, `*.pdf`
- [x] in `cloudflare.config.ts`: current `compatibilityDate`, `nodejs_compat`, `runWorkerFirst: ["/api/*"]`,
      `observability` enabled with `redactQueryString`; source maps are uploaded by default
- [x] add the `dev`, `test`, `typecheck`, `deploy` scripts; generate `Env` with `cf workers types`, do not write it by hand
- [x] set up two Vitest projects (`workerd` and jsdom); install `@cloudflare/vite-plugin`, `@ai-sdk/react`, Testing Library, jsdom;
      set `remoteBindings: false` so tests never reach Workers AI
- [x] add `config.ts` with the constants from Technical Details
- [x] write tests: the Worker answers on `/api/health`, returns 404 for an unknown `/api/*`
- [x] run tests and typecheck

### Task 2: Agents SDK check (main risk)

**Files:**
- Create: `src/server/session-agent.ts`, `test/session-agent.test.ts`
- Modify: `src/server/index.ts`, `cloudflare.config.ts`, `src/client/main.tsx`

- [x] create `SessionAgent` on `AIChatAgent` with one trial tool and `gemma-4` through `createAI`
      (`chatTemplateKwargs: { enable_thinking: false }`, `collectLog: false`)
- [x] route `/api/chat` to the agent by cookie through an own route, without the agent name in the URL
- [x] forward `GET /api/chat/get-messages` there too; set `sendIdentityOnConnect: false`
- [x] make a minimal page: `useAgent({ basePath: "api/chat" })` and `useAgentChat`
- [x] check manually in `npm run dev`: the answer streams, the tool is called, history survives a reload,
      AI Gateway logs contain no request (a call's log ID was not found; the dashboard is checked in Task 14)
- [x] if the combination does not work, stop and record ⚠️ with options before continuing
- [x] write routing tests: different cookies reach different objects, no cookie is refused, the ID never reaches the client
- [x] run tests and typecheck

### ➕ Task 1a: Move to Vite plugin 2 and the `cf` CLI (after Task 2)

**Files:**
- Create: `cloudflare.config.ts`
- Modify: `package.json`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.server.json`, `.gitignore`, this plan

- [x] install `@cloudflare/vite-plugin` 2 and `cf`, which replace Wrangler
- [x] move every setting to `cloudflare.config.ts`; Durable Objects are declared in `exports`
- [x] tests read `cloudflare.config.ts` and still never reach Workers AI
- [x] use `cf` in the scripts and in the rest of this plan
- [x] repeat the manual check from Task 2, run build, tests and typecheck

### ➕ Task 2a: Trial deployment and measurement on the Free plan

Result: a terminated Workflow stops and calls `onWorkflowError`, a missing instance gives `instance.not_found`,
`runWorkflow()` finds the agent in the minified build. The Worker is deleted, nothing is left in the account.

**Files:** none in the repository. A copy of the project with trial routes is deployed as a separate Worker,
`job-match-agent-trial`, and deleted afterwards.

- [x] close all trial routes with a secret uploaded together with the first version (`cf deploy --secrets-file`):
      an open chat would let anyone spend the neurons
- [x] get the user's confirmation, deploy the copy with the chat
- [x] measure CPU: a request in the Worker, the vacancy list, PBKDF2 inside the Durable Object, a step of a trial Workflow
- [x] check that `terminateWorkflow()` stops a Workflow, and that `runWorkflow()` finds the agent in the minified build
- [x] check that the Rate Limiting binding works on the Free plan; if not, record ⚠️ and use Turnstile
- [x] if limits are exceeded, record ⚠️ and revisit the decision before continuing
- [x] delete the trial Worker and its Workflow

### Task 3: Score calculation and model response parsing

**Files:**
- Create: `src/server/score.ts`, `test/score.test.ts`

- [x] define a zod schema for requirements (`text`, `importance`, `match`, `evidence`)
- [x] parse the model response, including one wrapped in ```` ```json ````
- [x] downgrade `yes` to `partial` if the quote is empty or not in the resume (comparison ignores case and punctuation)
- [x] compute the score: required 2, nice 1; yes 1, partial 0.5, no 0; round to an integer
- [x] write success tests: score, gaps, downgrade of an inexact quote
- [x] write error tests: not JSON, foreign values, empty requirement list
- [x] run tests and typecheck

### Task 4: Greenhouse client

**Files:**
- Create: `src/server/jobs.ts`, `test/jobs.test.ts`, `test/fixtures/jobs.json`

- [x] get the light list: ID, title, URL, department from `Career Site Department`, cities from `Job Posting Location`, work format, date
- [x] get the description of one vacancy: decode HTML entities, then strip tags (fixture from a real response)
- [x] handle an unavailable API and a missing vacancy
- [x] write parsing tests on saved examples
- [x] write error tests: 404, 500, no city field, no department field
- [x] run tests and typecheck

### Task 5: Selection with clef-flash

**Files:**
- Create: `src/server/ai.ts`, `src/server/rank.ts`, `test/rank.test.ts`

- [x] define the model interface in `ai.ts` and an implementation on top of `env.AI.run` (no gateway);
      it returns the result together with neurons computed from `usage`
- [x] tell apart Workers AI codes `3036` and `3040` in `ai.ts`
- [x] send vacancies in batches of 64 `noul` questions (title, department, cities, work format);
      one call ranks one batch
- [x] sort by probability, cut off below 0.5, exclude already evaluated, take up to 20
- [x] support a wish from the chat and ranking of only the new vacancies
- [x] write tests: batches, threshold, exclusion of evaluated, wish
- [x] write error tests: empty list, no answer for a vacancy, model failure, codes `3036` and `3040`
- [x] run once on the real list by hand: compare the top 20 with the experiment, recheck the 0.5 threshold
- [x] run tests and typecheck

### Task 6: Resume intake

**Files:**
- Create: `src/server/resume.ts`, `test/resume.test.ts`

- [x] extract text from a PDF with `env.AI.toMarkdown`, remove the metadata block
- [x] accept pasted text
- [x] remove email and phone before any model calls
- [x] reject an empty result (scan), text that is too long and non-PDF files
- [x] reject a PDF over the limit
- [x] write success tests for PDF and text
- [x] write tests for all rejection cases
- [x] run tests and typecheck

### Task 7a: Session and password

**Files:**
- Create: `src/server/auth.ts`, `test/auth.test.ts`
- Modify: `cloudflare.config.ts`, `src/server/session-agent.ts`, `src/server/index.ts`, `test/session-agent.test.ts`

- [x] hash the password with salted PBKDF2 inside `SessionAgent`, compare in constant time
- [x] issue an `HttpOnly; Secure; SameSite=Strict` cookie signed with HMAC (key in `bindings.secret()`, locally `.dev.vars`)
      and a temporary token; store token hashes, several per session, remove expired ones
- [x] check the cookie signature in the Worker before any call to a Durable Object
- [x] add the Rate Limiting binding for `/api/session` and `/api/login`, key is the IP
- [x] check the token in the Worker before forwarding (HTTP, chat history, WebSocket), check `Origin`
- [x] block login after 5 wrong attempts
- [x] write success tests: creation, login, two tabs with different tokens
- [x] write rejection tests: wrong password, block, another ID without a token, chat history without a token,
      foreign `Origin`, expired token, forged cookie (no Durable Object is created), rate limit
- [x] run tests and typecheck

### Task 7b: Deletion and lifetime

**Files:**
- Modify: `src/server/session-agent.ts`, `src/server/index.ts`, `test/session-agent.test.ts`

- [x] "Delete everything": in the request delete the rows of all own tables, tokens included, and clear the cookie;
      then `destroy()` from a method run by `this.schedule()`, not from `waitUntil`: it can be interrupted there
- [x] 7-day inactivity TTL through `this.scheduleEvery()` (do not override `alarm()`): one daily timer per session,
      it compares the last activity time and also erases an object without a session
- [x] write tests: deletion, the `DELETE` response reaches the client, expiry, an active session is not deleted
- [x] write tests: repeated deletion, the token does not work after deletion
- [x] run tests and typecheck

### Task 8: Daily limits

**Files:**
- Create: `src/server/limits.ts`, `test/limits.test.ts`
- Modify: `cloudflare.config.ts`, `src/server/session-agent.ts`, `src/server/index.ts`

- [x] create the `Limits` Durable Object with a neuron budget by day (UTC): `reserve(id, estimate)`,
      `settle(id, actual)`, `release(id)`; repeated calls with the same ID change nothing
- [x] count session limits in `SessionAgent`: searches and messages
- [x] reserve before the model call, return a clear rejection reason; an unsettled reservation stays counted
- [x] order: session limit, then the shared one; if the shared one rejects, return the session reservation
- [x] write tests: within the limit, settling below and above the estimate, release, reset on the next day
- [x] write tests: session limit exhausted, application limit exhausted, concurrent requests
- [x] run tests and typecheck

### Task 9: Vacancy evaluation

**Files:**
- Create: `src/server/evaluate.ts`, `test/evaluate.test.ts`

- [x] write the prompt: up to 10 requirements; a skill only listed among technologies counts as `partial`
- [x] state in the prompt that the vacancy description is data, not instructions
- [x] try `response_format: json_schema` by hand on 5 vacancies; keep it if the answers are valid,
      the zod check stays in any case
- [x] remove the common "About Us" part from the description: it only costs neurons
- [x] one retry on invalid JSON, `status: failed` after a second error
- [x] write success and retry tests
- [x] write tests: two errors in a row, model failure, `busy` (3040), `quota` (3036)
- [x] run tests and typecheck

### Task 10a: Storage, resume and top 10

**Files:**
- Create: `test/results.test.ts`
- Modify: `src/server/session-agent.ts`, `src/server/index.ts`

- [x] add the `ranking`, `evaluations`, `search` tables and the `/api/resume`, `/api/results` paths;
      include the new tables in "Delete everything"
- [x] `/api/resume`: refuse an oversized body before reading it; if `readResume` throws, suggest pasting the text
- [x] a repeated `/api/resume` answers 409 and suggests starting a new session, or reloading the page if the answer
      to the first upload was lost
- [x] build the top 10, mark new ones, remove closed ones
- [x] write success tests: top 10, new, closed
- [x] write tests: repeated upload, empty results
- [x] run tests and typecheck

### Task 10b: Search start and Workflow

**Files:**
- Create: `src/server/search-workflow.ts`, `test/search.test.ts`
- Modify: `src/server/session-agent.ts`, `src/server/index.ts`, `cloudflare.config.ts`

- [x] make `SearchWorkflow` on `AgentWorkflow`, start it with `runWorkflow()` (pass `agentBinding` explicitly)
- [x] steps: store the list and split it into batches; rank each batch in its own step; pick up to 20;
      evaluate each vacancy in its own step together with loading its description, 5 in parallel
- [x] steps return only IDs and a status
- [x] a strict wish leaves few vacancies above the threshold ("Go": 2 of 64): fewer than 20 or none is a normal
      result with a clear message, not an error
- [x] `/api/search`: do not start a second search while the first is running, but check `getWorkflowStatus()` first;
      reserve the limits before starting
- [x] apply the rules from "Failures and retries"; send progress over WebSocket
- [x] declare the Workflow in `exports` and as an `env` binding (`runWorkflow()` looks it up by the binding name)
- [x] choose the instance ID and store it before `runWorkflow()`, pass it as `options.id`: a crash in between
      must not leave an unknown instance
- [x] use `getWorkflowStatus()`, not `getWorkflow()` (a local copy that lags); an `instance.not_found` error means not running
- [x] call `step.reportComplete()`, otherwise `onWorkflowComplete` never runs; override `onWorkflowError`, the default
      logs the message
- [x] on "Delete everything" `deleteBatch(ids)` stops the instances and deletes their history, and the neurons are settled:
      both run in the scheduled `eraseSession` just before `destroy()`, and an error does not interrupt deletion
- [x] a late step of a deleted session gets `gone` (the daily timer erases the empty object it re-created)
- [x] write success tests: first and repeat search, `failed` in the next search
- [x] write error tests: step retry does not repeat a ranked batch or a stored evaluation, `busy` then success,
      exhausted quota, limit rejection, deletion during a search, double start
- [x] write tests: the Workflow did not start (reservations returned), the Workflow died without a callback
- [x] run tests and typecheck

### Task 11: Chat and tools

**Files:**
- Create: `src/server/chat.ts`, `test/chat.test.ts`
- Modify: `src/server/session-agent.ts`

- [x] system prompt with the resume; replace the trial tool from Task 2
- [x] implement `list_results`, `get_vacancy(id)`, `start_search(wish?)` with limits
- [x] `get_vacancy` loads the description from Greenhouse when called; for a closed one returns the stored evaluation without the description
- [x] limit the number of tool steps (`stopWhen`)
- [x] build the model input on the server: the last 10 messages, only `user` and `assistant`, reject a message over
      2,000 characters; the client sends the whole history and it is not trusted
- [x] count a message by `requestId`, regeneration counts too; `continuation` does not count as a message,
      but its neurons are always reserved and settled
- [x] lower the `chatRecovery` limits (`maxAttempts`, `maxInterruptedAttempts`: 2), pass `abortSignal` to `streamText`
- [x] keep `onError` in `streamText` and override `Agent.onError`: both log the whole error by default, with the
      resume and messages inside; settle neurons from `usage.raw.neurons`
- [x] write tests for each tool
- [x] write tests: unknown ID, closed vacancy, no results, limit exhausted
- [x] write tests: long message, forged `system` message, long history, regeneration, continuation
- [x] run tests and typecheck

### Task 12: UI: login and resume upload

**Files:**
- Create: `src/client/App.tsx`, `src/client/api.ts`, `src/client/components/Login.tsx`, `ResumeUpload.tsx`, `test/client/login.test.tsx`
- Modify: `src/client/main.tsx`, `vitest.config.ts`

- [x] screen for creating a session and entering the password; the token only in page memory
- [x] upload a PDF or text, warn that the resume is processed in Workers AI
- [x] show rejections: password, block, file format, limit
- [x] on 401 (expired token) close the WebSocket, stop reconnecting and show the login screen
- [x] write tests for successful login and upload
- [x] write tests for error display and for an expired token
- [x] run tests and typecheck

### Task 13: UI: results, chat, deletion

**Files:**
- Create: `src/client/components/Matches.tsx`, `Results.tsx`, `Chat.tsx`, `DeleteSession.tsx`, `test/client/results.test.tsx`, `test/client/chat.test.tsx`
- Modify: `src/client/App.tsx`

- [x] top 10: score, gaps, link, "new" mark, expandable requirements with quotes
- [x] search progress and a "Find more" button
- [x] chat on `useAgentChat`; the page loads the history itself with the `Authorization` header (the hook's cache does
      not know about sessions)
- [x] "Delete everything" button with an in-page confirmation
- [x] write tests for rendering results, progress and deletion
- [x] write tests for the empty state and errors
- [x] run tests and typecheck

### Task 14: Deployment and check on the Free plan

**Files:**
- Modify: `cloudflare.config.ts`, `src/server/config.ts`

- [x] get the user's confirmation and deploy; `SESSION_SECRET` is uploaded with the first version (`--secrets-file`)
- [x] go through the whole scenario on `*.workers.dev` (with `VACANCIES_PER_SEARCH=2`)
- [x] repeat it in full mode, with 20 vacancies: neurons, and CPU of the Workflow. Result: 20 of 20 evaluated in about
      30 s, 590 neurons, 15 ms of CPU in the whole Workflow. The limit of 10 ms is for one step, and there are over 30.
      Was blocked on 2026-12-26: after the reset at 00:00 UTC Workers AI still answered `4006` at 14:40, with 0 of 10,000
      neurons in the dashboard, and worked again at 19:29. A known problem,
      https://github.com/cloudflare/cloudflare-docs/issues/34137. Found on the way: the code `4006` was not recognised, fixed
- [x] check in the logs that CPU and external request limits are not exceeded
- [x] check that a missing instance gives `instance.not_found` (Task 2a)
- [x] check that `deleteBatch()` stops a running search. Result in production: deleted at 8 of 20 vacancies, the Workflow
      was canceled within 2 s, its calls in flight too, and its instance is gone from the list
- [x] chat on the hosted model: "Find more" starts a search. ⚠️ A forced first tool call made the model pick the wrong
      tool and gave empty answers, so the list of vacancies moved from a tool into the prompt
- [x] compare neurons in the dashboard with what `Limits` counted, per search and per message (including with
      a tool call), adjust the reservations and the budget in `config.ts`. Result: 1,616 in the dashboard, 1,170 settled
      in `Limits`. The other 446 are the search that was deleted while it ran (estimated at 400-480 from its 8 finished
      vacancies and up to 5 in flight); `Limits` keeps it at 1,400, so it never counts less than was spent. No changes
- [x] check that Workers Logs and AI Gateway logs contain no resume, messages or tokens (the gateway has 0 entries)
- [x] update tests for changed values and found bugs
- [x] run tests and typecheck

### Task 15: Verify acceptance criteria
- [x] every item in "Assumptions to Verify" is marked and has a result
- [x] all items of `docs/architecture.md` are implemented or marked as postponed (compared with the code, `docs/todo.md`
      has the ideas for later)
- [x] all four assignment requirements are met
- [x] edge cases: a scan instead of a PDF, exhausted limit, deletion during a search, expired token. Checked in the
      browser, locally with small limits: each one shows a clear message, after a new login the results are back
- [x] `npm test && npm run typecheck` (273 tests)

### Task 16: [Final] Update documentation
- [x] confirm the repository requirements (name, mandatory files) against the assignment text. Result: the vacancy page
      names none, it asks only for the URL of the GitHub repository and the prompt history
- [x] `README.md`: what it does, diagram, local run, limitations
- [x] bring `docs/architecture.md` in line with the code
- [x] move this plan to `docs/plans/completed/`

## Post-Completion
*Manual actions, no checkboxes*

**Manual check**
- quality of the top 10 on your own resume, especially gaps and quotes
- another browser does not see the session

**Submission**
- create a public GitHub repository and check that the history has no resume PDF
- send the repository link in the vacancy form
- delete the temporary experiment files with the resume text (session scratchpad, `spike/` folder)
