# Chat opens with the first result, the search writes logs

## Overview
- While the first search runs there is nothing to ask about, but the chat is open and even offers "Why is the first
  vacancy the best match?". The answer is useless and costs one of the 20 messages of the day.
- The server logs only errors. Nobody sees in the console whether a search moves on. The refusal `4006` of Workers AI was
  not in the logs at all, only in the history of the Workflow.

## Development Approach
- one sub-agent per task, the lead reviews every diff, reruns the checks and ticks the boxes
- the smallest change, no new dependencies, no change of the HTTP API or of the tables
- tests for new behaviour, `npm test && npm run typecheck` pass after each task

## Technical Details

### Chat
`Matches` knows the search and the results and gives `Chat` two flags: `hasResults` and `isSearching`.
The chat is locked while `isSearching && !hasResults`.

| State | Input and "Send" | Examples |
|---|---|---|
| first search runs, no result yet | disabled, with a hint | all, disabled |
| there are results, also during "Find more" | enabled | all |
| no search runs and there are no results (failed, stopped, nothing found) | enabled | only "Find more, …" |

- Hint: "You can ask questions as soon as the first result is here."
- A text that is already typed stays. "Stop" of a running answer always works.
- Only the page changes: the server still answers such a message, it does no harm.

### Logs
One line per step, with the first 8 characters of the search ID, because searches of different sessions run in parallel:

```
search 70c04c92: 542 vacancies to rank
search 70c04c92: ranked 64 of 542, 27 s
search 70c04c92: 20 vacancies to evaluate
search 70c04c92: evaluated 1 of 20, 12 s
search 70c04c92: done, 612 neurons
search 70c04c92: stopped (quota)
```

- The numbers come from the stored state (`readSearchState`), there is no new counter. The seconds are the time of this step.
- A busy model is a warning. A failed call of Workers AI is an error with its code only.
- Never in the logs: resume, wish, quotes, messages, titles of vacancies, the session ID (the agent name), tokens.
- One plain function or method writes the lines. No logger class, no levels in the config, no dependency.

## Implementation Steps

### Task 1: The chat opens with the first result
**Files:** `src/client/components/Matches.tsx`, `src/client/components/Chat.tsx`, `test/client/chat.test.tsx`,
`test/client/results.test.tsx`

- [x] lock the chat and choose the examples as in the table
- [x] write tests: each row of the table, the chat opens when the first result arrives over the WebSocket, a typed text
      stays, "Stop" works in a locked chat
- [x] run tests and typecheck

### Task 2: Progress of the search in the logs
**Files:** `src/server/session-agent.ts`, `src/server/ai.ts`, `test/search.test.ts`, `test/rank.test.ts`,
`docs/architecture.md` ("Observability")

- [x] write the lines above, also for a search that is stopped, cancelled or interrupted
- [x] log the code of a failed call of Workers AI before the error is thrown
- [x] write tests: the lines of a whole search, a busy model, an unknown code; no private text and no session ID in any line
- [x] run tests and typecheck

### Task 3: Verify (lead)
- [x] in the browser with local Gemma: the chat is locked, opens with the first result, the lines are in the console
- [x] requests to Workers AI are unchanged
- [x] tests, typecheck and build
- [x] move this plan to `docs/plans/completed/`
