# Cloudflare job-matching agent: architecture

## What it does
The user uploads a resume (text or PDF). The search starts on its own, nothing else has to be entered.
Result: the top 10 vacancies with a 0-100 score and gaps
(gaps: vacancy requirements answered "partial" or "no" against the resume). The chat is for questions and refinements.
One session = one resume. A new resume means a new session.

## Stack
Frontend: React + Vite (chat through Agents SDK hooks), deployed as the static files of the same Worker.
Backend: TypeScript, Cloudflare Workers, Agents SDK (Durable Objects, WebSocket), Workflows,
Workers AI:
- selection: `clef-flash` (decision model);
- detailed scoring and chat: `gemma-4-26b-a4b-it`.
Models and limits are set in `src/server/config.ts`. TypeScript is strict, and indexed access and unused code are
checked too (`tsconfig.json`).

## Diagram
    Browser (chat, resume, top 10, "Delete everything")
       | HTTP and WebSocket, cookie + token
    Worker (static files, routing, access check)
       |
    Durable Object (one per session)
       | resume, ranking, results, chat; makes all model and Greenhouse calls
       ^
       | each step calls one agent method, gets back only a number, vacancy IDs or a status
    Search Workflow (AgentWorkflow): list -> rank in batches -> pick 20
                                     -> evaluate, 5 in parallel

    Limits Durable Object (one per application): daily neuron budget

## Search
1. Download the vacancy list without descriptions (about 0.5 MB): ID, title, department
   (`Career Site Department`), work format, cities, publication date.
2. Drop the vacancies that are already ranked. With a wish from the chat, drop only the evaluated ones: a wish needs
   a new ranking.
3. `clef-flash` receives the resume and, for each vacancy, the question "is this vacancy a good match?" (title,
   department, cities, work format). Vacancies are sent in batches of 64, each batch is stored as soon as it is
   ranked. The model returns a probability, which is used for sorting. The ranking without a wish is kept for the next
   searches, the ranking with a wish is only for its own search.
4. Vacancies with a probability below the threshold are dropped (threshold 0.5).
   Up to 20 of the best unevaluated ones are taken from the rest.
5. Each one is evaluated in its own Workflow step, 5 in parallel: the step loads the description
   and makes a separate model request.

A step that fails is retried a few times with a growing delay. Finished batches and evaluations are not paid for again.
A batch or a vacancy that still fails does not stop the search: the next search tries it again.

A repeat search takes the next 20 from the stored ranking. New vacancies are added to the ranking.
The top 10 is built from all stored evaluations, new ones are marked. If a search finds nothing that gets into it, the
page says so and suggests asking the chat, which knows up to 50 evaluated vacancies.
Closed vacancies (absent from the fresh list) are removed from the top 10.
We assume vacancies do not change: an evaluated ID is not checked again.

### Progress
The page does not ask for progress, the Durable Object sends it. The WebSocket message `results` has the whole state:
the search and the top 10. It is sent on every change and to every new connection, so nothing is lost while a page is
not connected. The types are in `src/shared/api.ts`.

- Stages: `loading`, `ranking`, `evaluating`, each with the number of done vacancies and their total. The done ones are
  counted from the stored rankings and evaluations, there is no separate counter.
- Status: `running`, `done` or `stopped`, with a message that tells why the search stopped or found nothing.
- Stop: "Stop search" (`DELETE /api/search`) only marks the search as stopped. The Workflow is not terminated: its last
  steps do nothing, and then it settles the neurons that were spent. A stopped search counts in the daily limit.
- Busy mark: the model is busy and the step will be repeated. The next finished step removes it.

`GET /api/results` serves the first load. The page also calls it after a failed connection, only to find out whether
the token has expired.

## Chat
There are no separately stored preferences. The user writes wishes in the chat and the model acts on them.

- Questions about and reordering of already evaluated vacancies ("Go first, then JS", "why 62?"):
  the model answers in the chat from the stored results. Scores and the top 10 on the page do not change.
- "Find more, I want Go": starts a search for the next 20, the wish is passed to selection
  for this run only.

### History
The model gets the last 10 user and assistant messages, only their texts.
The client sends its own copy of the history, so it is not trusted. The server adds only new user messages from it, and
limits what is stored, also when a message is refused:
- a user message that is empty, longer than 2,000 characters, or larger than 10,000 characters as JSON (metadata,
  files) is deleted as soon as it is stored;
- the history keeps the latest 100 messages.

### Chat tools
The resume goes straight into the system prompt: it is small and needed in almost every answer.

- `get_vacancy(id)`: description, score, requirements with answers and quotes, URL.
- `start_search(wish?)`: starts a search for the next 20, subject to limits.

The list of evaluated vacancies (up to 50: title, cities, score, short requirements with their marks, whether it is
closed) is a part of the prompt and not a tool. As a tool it was skipped and the facts were invented, and when the
model was forced to call a tool first, `gemma-4` on Workers AI picked the wrong one and did not start a search. After
the list comes the state of the latest search with the titles that it found. Without it the model believed that the
search was still running.
Tools run inside the Durable Object, so they see only their own session's data.
WebSocket connections are readonly: the client can send, regenerate, stop and clear, but cannot change stored messages,
write as the assistant or send tool results.
Deleting data through a tool is not possible: only with the "Delete everything" button.
Selection and evaluation need no tools: code passes them the data.

## Scoring
For each requirement the model answers "yes / partial / no" with a quote from the resume.
Code computes the score: a required item weighs 2, a nice-to-have 1; yes = 1, partial = 0.5, no = 0.
Score = 100 * earned / maximum, rounded to an integer.

Code also checks that the quote is in the resume. A quote that is not there is dropped, and "yes" becomes "partial".
A skill that is only listed among technologies counts as "partial", this is a rule in the prompt.

## Session and access
- Public routes: `GET /api/health`, `POST /api/session` and `POST /api/login`. One check (cookie, `Origin`, token) stands
  before all the others, so an unknown `/api` path without a session answers 401 and not 404.
- Session ID: random, in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie signed with HMAC.
  The Worker checks the signature first, so a made-up cookie does not create a Durable Object.
- Session creation and login are limited together to 10 requests a minute per IP (Rate Limiting binding).
- A password is set when the session is created. Only a salted hash is stored.
- The password is entered again every time the page is opened. The server issues a temporary token
  that lives in page memory. Only token hashes are stored, several at once, so a second tab does not log out
  the first. When a token expires (12 hours) the page shows the login screen. Without the token the session gives out no
  data; the ID alone is not enough.
- After 5 wrong attempts login is blocked for 15 minutes.
- A forgotten password cannot be recovered: a new session is started.
- "Delete everything" erases the resume, results, tokens and password at once; the chat history and the object
  itself are erased right after by a scheduled `destroy()`, which survives an interruption.
- Data with no activity is deleted after 7 days: a timer checks the last activity once a day, so it may take up to 8.
  The same timer erases an empty object that an old cookie or a late Workflow step has re-created.
- The Workflow history is deleted together with the session. If that fails, it keeps the session ID and vacancy IDs
  for up to 3 days (Free plan retention). It has no resume, quotes or password, and the ID alone gives no access.
- Security headers of the page (`Content-Security-Policy`, `nosniff`, no referrer) are in `public/_headers`, because
  static files are served without running the Worker. The dev server does not apply them.

## Limits
- Per session per day (UTC): 2 searches and 20 chat messages. A regenerated answer counts as a message. A search or a
  message that is refused or could not start does not count.
- For the whole application per day: 9,000 neurons out of the free 10,000. The counter lives in a separate shared
  Durable Object. An estimate is reserved before the work (1,400 for a search, 200 for a message) and corrected from
  the actual `usage` afterwards. Work that runs across midnight UTC is counted for the day it started.
- The budget must not count less than was spent. If a session is deleted during a search, or a chat answer is cut off,
  the calls in flight are still paid for. So this search and this model call stay at their estimates.
- When a limit is exhausted the user sees a clear message, stored results stay available.

Calculation: a search with a short resume is about 600 neurons (590 measured in production with 20 evaluations), with
a resume of almost the longest size about 1,100 (measured too). A chat message is about 15 with a short list of
vacancies and about 40 with 20 of them, a tool call adds another model call: about 70 together. So the budget is
enough for about two sessions that use up their own limits, or more lighter ones. A second search without a wish costs
less, about 350 with a short resume: the ranking is already there.

## Technical decisions
- **Selection:** `clef-flash` accepts up to 64 questions per request, 542 vacancies make 9 requests.
  A `state` (resume) that is too long is silently truncated: limit the resume length on input
  (10,000 characters).
- **PDF:** `env.AI.toMarkdown`, free for PDF. The description of images is off, because it could use a paid model. If no
  text is extracted (a scan), we ask the user to paste the text.
- **Model calls:** selection and evaluation call `env.AI.run` directly. The chat uses `createAI` from
  `agents/models/ai-sdk` (`workers-ai-provider` is deprecated). It goes through AI Gateway, which logs requests
  by default, so `collectLog: false` is set: otherwise the resume would be stored in the logs.
- **JSON from `gemma-4`:** it is not on the list of models with JSON Mode, but it follows
  `response_format: json_schema` (21 of 21 answers were valid). In any case we validate against a schema and ask once
  more after an invalid answer. After a second one the vacancy counts as failed. Thinking is off
  (`enable_thinking: false`).
- **Workflow:** `AgentWorkflow` started with `runWorkflow()`. It passes the agent name to the Workflow and gives
  completion and error callbacks. The error callback is best-effort, so before refusing a second
  search the agent checks the real state with `getWorkflowStatus()`.
- **Workers AI errors:** both arrive as HTTP 429, so the internal code is checked. `3036` and `4006` (daily quota used
  up, only the first one is documented) stop the search, `3040` (no capacity right now) is retried with a delay.
- **External requests** (50 per invocation on Free): every step calls an agent method, which is a separate invocation
  with one to three external requests (the list, one selection batch, or one description and its evaluation).
- **CPU:** we do not download the full list with descriptions. The limit is 10 ms for a request to the Worker and for a
  step of the Workflow. They mostly wait on the network, which does not count. Measured: up to 4 ms in the Worker,
  15-22 ms in a whole Workflow with 20 vacancies, which has more than 30 steps.
- **Privacy:** Workflow steps read the resume from the Durable Object and return neither it nor quotes.
- **Observability:** Workers Logs and source maps are on. `redactQueryString` is on because the WebSocket token
  is sent in the query. The progress of a search is logged with the first 8 characters of its ID, a failed call of
  Workers AI only with its code. The resume, wish, quotes, messages, vacancy titles, session ID and tokens are never
  logged.

## Local development
The dev server runs the Worker, the Durable Objects and the Workflow on the computer. Workers AI has no local version, so
the AI binding is remote. The dev server connects it at the start, also with local models. This needs a Cloudflare login
and a `workers.dev` subdomain, but no neurons.

Two settings save neurons:
- `VACANCIES_PER_SEARCH`: how many vacancies one search evaluates, 20 by default.
- `OLLAMA_MODEL`: a model in Ollama that replaces all three models. `resolveModelIds` in `config.ts` gives them the ID
  `ollama/<name>`, and `withOllama` takes the place of the AI binding. Only the PDF conversion, which is free, still uses
  Cloudflare. A resume pasted as text is not sent there.

**Selection by a chat model.** Clef has its own request format: a separate yes/no question for each vacancy, answered with
a probability. Any other model gets one chat request with the numbered vacancies of a batch, and rates each of them from
0 to 10. The rating divided by 10 is the probability. A vacancy without a valid rating stays unranked.

**Speed.** Ollama works on one request at a time, so batches and evaluations run one by one and not 5 in parallel.
Measured with `gemma4:26b` on an M1 Pro with 32 GB: about 3 minutes to rank 542 vacancies, 10-18 s per evaluation.

**Where the settings come from.** `cloudflare.config.ts` reads both from the environment. The Cloudflare plugin takes only
secrets from `.dev.vars`, so `vite.config.ts` loads this file into the environment, only for the dev server. A variable
set in the shell wins over the file. A build and a deployment ignore the file and see only the shell, so `OLLAMA_MODEL`
must not be set there for a deployment: the deployed application would look for Ollama.

## Accepted limitations
- The token is checked when a request or a WebSocket starts: a chat that is already open is not cut off after 12 hours.
- Selection uses only title, department, city and work format: a vacancy with an unobvious title may be missed.
- The limits per session are for fairness, not protection: a new session gives new ones, and a changed client can repeat
  a message under the same request ID. The neuron budget of the application counts every answer.
- A message that is refused because of a limit stays in the history of its session, and the model sees it with the next
  one.
- If a Workflow dies without calling the agent, an open page shows the last state until it is reloaded.
- The daily limit is shared: strangers may use it up before the reviewer does. The reliable fix is Workers Paid.

## Experiment results (2026-12-25, one resume)
- **PDF:** `toMarkdown` extracted the text cleanly.
- **`clef-flash` selection:** 542 vacancies in 5.5 s, 76k tokens (about 264 neurons). The top 20 is relevant.
  With the department in the question 35 vacancies pass with a probability >= 0.5 (36 without it), and Sales and
  Marketing roles drop out; we keep the 0.5 threshold. A strict wish ("I want Go") leaves only a few vacancies,
  because titles rarely name a language.
- **`gemma-4` selection** (for comparison): 3 of 20 matched; the list included product managers, managers
  and Business Development. Not used in production. The later prompt for local models does better: for another resume
  its best 10 were all fitting engineering roles.
- **`gemma-4` evaluation:** valid JSON 5 of 5, an unsuitable vacancy got 28, suitable ones 74-100. Without the common
  company text about 17 neurons and 5 s per vacancy.
- **`gemma-4` tools:** the right tool was chosen in 3 of 3 requests (direct model call, not through Agents SDK).
