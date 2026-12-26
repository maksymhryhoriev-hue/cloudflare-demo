# Cloudflare job match

Upload a resume and get the ten open Cloudflare vacancies that fit it best, each with a score from 0 to 100 and the gaps.
Then discuss them in a chat: "Why 62?", "Go first, then JS", "Find more, I want to work remotely".

An unofficial project, not affiliated with Cloudflare.

See what it looks like: [docs/screenshots.md](docs/screenshots.md).

## How it works

```mermaid
flowchart LR
  Browser -->|HTTP, WebSocket| Worker
  Worker --> Agent["SessionAgent<br/>(Durable Object, one per session)"]
  Agent -->|runWorkflow| Workflow["SearchWorkflow"]
  Workflow -->|one method per step| Agent
  Agent --> AI["Workers AI"]
  Agent --> Jobs["Greenhouse<br/>(Cloudflare vacancies)"]
  Agent --> Limits["Limits<br/>(Durable Object, one for all)"]
```

1. Workers AI turns the PDF into text, and the code removes email addresses and phone numbers from it.
2. `clef-flash`, a decision model, estimates for every open vacancy how likely it fits the resume.
3. `gemma-4` compares the 20 best with the resume, requirement by requirement, and quotes the resume as proof.
   Code checks the quotes and computes the score.
4. The page shows the progress and the results as they arrive. The chat answers from them and can start the next search.

| Part of the assignment | Here |
|---|---|
| LLM | Workers AI: `clef-flash` selects, `gemma-4-26b-a4b-it` evaluates and chats |
| Coordination | A Workflow runs the search, Durable Objects hold the sessions and the daily limits |
| User input | Chat over WebSocket (Agents SDK, React) |
| Memory | SQLite in the Durable Object: resume, results, chat history |

The reasons behind the design are in [docs/architecture.md](docs/architecture.md).

## Run locally

You need Node.js 26 and a Cloudflare account with a `workers.dev` subdomain. The free plan is enough. Workers AI has no
local version, so the dev server connects to your account at the start. The connection itself uses no neurons, the daily
units of Workers AI.

### Without neurons

All models run in [Ollama](https://ollama.com) on your computer. Gemma 4 is an 18 GB download, tested on an M1 Pro with
32 GB of memory.

1. Install and start Ollama, then download the model:

   ```sh
   ollama pull gemma4:26b
   ```

2. In the folder of this repository, install the packages, log in and create the settings file:

   ```sh
   npm install
   npx cf auth login
   cp .dev.vars.example .dev.vars
   ```

3. Edit `.dev.vars`. Replace the value of `SESSION_SECRET` with the output of `openssl rand -base64 32`, and remove the
   `#` before these two lines:

   ```sh
   VACANCIES_PER_SEARCH=2
   OLLAMA_MODEL=gemma4:26b
   ```

4. Start the application and open the address that it prints:

   ```sh
   npm run dev
   ```

5. Create a session with any password of 8 characters or more, and give it a resume. Text that you paste is not sent to
   Cloudflare. A PDF is sent there for conversion, which is free.

The first search ranks all open vacancies, about 3 minutes for 542 of them. Then each evaluation takes 10 to 18 seconds.
The page shows the progress. A chat answer appears in one piece.

Another model must support tools and answers in a JSON schema. Only Gemma 4 is tested.

### With Workers AI

Do the same without Ollama, and leave `OLLAMA_MODEL` commented out in `.dev.vars`. The free plan gives 10,000 neurons a
day. A full search takes 600 to 1,100 of them, a chat message about 15 to 100.

`VACANCIES_PER_SEARCH=2` makes a search evaluate 2 vacancies and not 20. The selection still takes about 270 neurons, but
the next search without a wish reuses it.

### Tests

Tests and type check, neither uses neurons:

```sh
npm test
npm run typecheck
```

## Deploy

**The first time**, upload the secret that signs the session cookies together with the code:

```sh
npx cf auth login
echo "SESSION_SECRET=$(openssl rand -base64 32)" > .env.secret
npm run deploy -- --secrets-file .env.secret
rm .env.secret
```

The last lines of the output show the address. Your account needs a `workers.dev` subdomain.

**After that** the secret stays in Cloudflare:

```sh
npm run deploy                          # full mode, 20 vacancies per search
VACANCIES_PER_SEARCH=2 npm run deploy   # small mode, to save neurons
```

The number belongs to the deployment: to change the mode, deploy again. A deployment ignores `.dev.vars` and takes the
settings from the shell. Do not set `OLLAMA_MODEL` there: the deployed application cannot reach your Ollama. Uploading a
new `SESSION_SECRET` ends all sessions.

## Remove

This deletes the application **with all sessions, resumes and results**. It cannot be undone.

```sh
npx cf workflows delete job-match-agent-search --force
npx cf workers delete job-match-agent --force
```

Check that nothing is left:

```sh
npx cf workers list
npx cf workflows list
npx cf durable-objects namespaces list
```

## Privacy

- A PDF goes to Workers AI for conversion as it is. Email addresses and phone numbers in common formats are removed from
  the stored text. Other details, such as your name, stay in it.
- The resume, the results and the chat are only in the Durable Object of your session. They are not written to logs.
- "Delete everything" erases them. A session without activity is deleted after 7 days.

## Limitations

- A session has 2 searches and 20 messages a day. All sessions share the free daily neurons, so the application can run
  out of them until 00:00 UTC.
- The selection sees only the title, department, city and work format of a vacancy.
- A forgotten password cannot be recovered: start a new session.
