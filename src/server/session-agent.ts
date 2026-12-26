import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import type { Connection } from "agents";
import type { SessionChangeEvent } from "agents/sessions";
import type { LanguageModel } from "ai";
import type { ResultsMessage, ResultsResponse } from "../shared/api";
import { type Models, workersAi, workersAiChat } from "./ai";
import { hashPassword, hashToken, randomSecret, sameHash } from "./auth";
import { chatTools, isValidMessage, listVacancies, streamAnswer } from "./chat";
import {
  CHAT_STALL_TIMEOUT_MS,
  CHAT_STORED_MESSAGES,
  LOGIN_BLOCK_MS,
  MAX_LOGIN_ATTEMPTS,
  MESSAGE_RESERVED_NEURONS,
  resolveModelIds,
  SEARCH_RESERVED_NEURONS,
  SESSION_MESSAGES_PER_DAY,
  SESSION_SEARCHES_PER_DAY,
  SESSION_TTL_MS,
  TOKEN_TTL_MS,
} from "./config";
import { evaluateVacancy } from "./evaluate";
import { fetchDescription, fetchJobs } from "./jobs";
import { utcDay } from "./limits";
import { withOllama } from "./ollama";
import { pickCandidates, rankBatch, splitIntoBatches } from "./rank";
import { MESSAGE_REFUSALS } from "./refusals";
import { readResume, type ResumeRejection, type ResumeResult } from "./resume";
import {
  addNeurons,
  closeSearch,
  countFailed,
  countSearches,
  createSearchTables,
  deleteSearch,
  deleteSearchData,
  insertSearch,
  isEvaluated,
  readBatch,
  readEvaluatedIds,
  readRanking,
  readRunningSearch,
  readSearch,
  readSearchIds,
  readSearchState,
  readTopResults,
  readVacancy,
  saveEvaluation,
  saveRanking,
  saveRetrying,
  saveVacancies,
  type Search,
  startStage,
  updateClosed,
} from "./search-data";

const INACTIVITY_CHECK_SECONDS = 24 * 60 * 60;
// Long enough for the response to leave: destroy() resets the object and would fail the request.
const DESTROY_DELAY_SECONDS = 2;
// The most that one call of deleteBatch() takes. Free plan keeps finished instances for 3 days only.
const MAX_DELETED_WORKFLOWS = 100;

const STOP_MESSAGES = {
  // Workers AI can refuse for many hours after the reset at 00:00 UTC.
  quota:
    "The free daily AI limit is used up. The results found so far are saved. Try again later, it can take up to a day.",
  no_list: "The Cloudflare vacancy list is unavailable right now. Try again later.",
  not_ranked: "The AI model is unavailable right now, so no vacancy was checked. Try again later.",
  interrupted: "The search was interrupted. The results found so far are saved. Start it again.",
  // The calls in flight are paid for, so their results still arrive after the stop.
  cancelled: "You stopped the search. Vacancies that were already being evaluated are still added.",
};

type LoginResult = { status: "ok"; token: string } | { status: "wrong_password" | "blocked" | "gone" };
/** `unavailable`: the PDF conversion service did not answer. */
export type SaveResumeStatus = "ok" | "exists" | "gone" | "unavailable" | ResumeRejection;
/**
 * `session_limit`: this session has used up its day. `app_limit`: the whole application has.
 * `unavailable`: something failed, and the session limit is not spent.
 */
type LimitRefusal = "session_limit" | "app_limit" | "unavailable";
export type StartSearchStatus = "started" | "running" | "no_resume" | LimitRefusal;
export type MessageRefusal = "no_resume" | "bad_length" | LimitRefusal;
/** `gone`: the search has ended or the session is deleted. */
type StepStatus = "ok" | "failed" | "quota" | "gone";

export class SessionAgent extends AIChatAgent<Env> {
  // The agent name is the session ID, and it must not reach the client.
  static override options = { sendIdentityOnConnect: false };

  override maxPersistedMessages = CHAT_STORED_MESSAGES;
  override chatStreamStallTimeoutMs = CHAT_STALL_TIMEOUT_MS;
  // Every attempt pays for its model calls. These limits mean one more attempt after a restart of the object, and
  // two after a stalled answer.
  override chatRecovery = {
    maxAttempts: 2,
    maxInterruptedAttempts: 2,
    terminalMessage: "The answer was interrupted. Send the message again.",
  };

  private isStartingSearch = false;

  /**
   * A readonly client can still chat, but its messages only add to the history: it cannot change stored messages,
   * write as the assistant, send tool results or set the agent state.
   */
  override shouldConnectionBeReadonly() {
    return true;
  }

  override async onStart() {
    // No row in `meta` means that the session does not exist.
    this.sql`CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      failed_logins INTEGER NOT NULL DEFAULT 0,
      blocked_until INTEGER NOT NULL DEFAULT 0,
      last_active_at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`;
    // One row per message counted today. Searches are counted by their own table.
    this.sql`CREATE TABLE IF NOT EXISTS counted_messages (request_id TEXT PRIMARY KEY, day TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS resume (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL)`;
    createSearchTables(this.ctx.storage.sql);
    this.sessions.subscribe((change) => this.limitHistory(change));

    // Set on every start, so an empty object that an old cookie re-creates is deleted too.
    // Unlike schedule(), a repeated call keeps the existing timer.
    await this.scheduleEvery(INACTIVITY_CHECK_SECONDS, "deleteIfInactive");
  }

  async deleteIfInactive() {
    const active = this.sql`SELECT 1 FROM meta WHERE last_active_at > ${Date.now() - SESSION_TTL_MS}`;
    if (active.length === 0) await this.destroy();
  }

  // The methods below are for the Worker only. Never mark them @callable: that opens them to the WebSocket client.

  async createSession(password: string): Promise<string> {
    const salt = randomSecret();
    const hash = await hashPassword(password, salt);
    this.sql`INSERT INTO meta (id, password_salt, password_hash, last_active_at)
      VALUES (1, ${salt}, ${hash}, ${Date.now()})`;
    return this.issueToken();
  }

  async login(password: string): Promise<LoginResult> {
    const [meta] = this.sql<{
      password_salt: string;
      password_hash: string;
      failed_logins: number;
      blocked_until: number;
    }>`SELECT password_salt, password_hash, failed_logins, blocked_until FROM meta`;
    if (!meta) return { status: "gone" };

    const now = Date.now();
    if (meta.blocked_until > now) return { status: "blocked" };

    // The attempt is counted as failed before hashing: parallel logins run during that await.
    const failedLogins = meta.blocked_until ? 1 : meta.failed_logins + 1;
    const blockedUntil = failedLogins >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_BLOCK_MS : 0;
    this.sql`UPDATE meta SET failed_logins = ${failedLogins}, blocked_until = ${blockedUntil}`;

    if (!sameHash(await hashPassword(password, meta.password_salt), meta.password_hash)) {
      return { status: "wrong_password" };
    }
    // The session can be deleted during the hashing.
    const updated = this.sql`UPDATE meta SET failed_logins = 0, blocked_until = 0, last_active_at = ${Date.now()}
      RETURNING id`;
    if (updated.length === 0) return { status: "gone" };
    return { status: "ok", token: await this.issueToken() };
  }

  /** A valid token also counts as activity. */
  async checkToken(token: string): Promise<boolean> {
    const hash = await hashToken(token);
    const now = Date.now();
    const updated = this.sql`UPDATE meta SET last_active_at = ${now}
      WHERE EXISTS (SELECT 1 FROM tokens WHERE hash = ${hash} AND expires_at > ${now})
      RETURNING id`;
    return updated.length > 0;
  }

  async deleteSession(): Promise<void> {
    const searchIds = readSearchIds(this.ctx.storage.sql, MAX_DELETED_WORKFLOWS);
    // Scheduled first: if anything after it fails, the object is still destroyed.
    await this.schedule(DESTROY_DELAY_SECONDS, "eraseSession", searchIds);
    this.sql`DELETE FROM meta`;
    this.sql`DELETE FROM tokens`;
    this.sql`DELETE FROM counted_messages`;
    this.sql`DELETE FROM resume`;
    deleteSearchData(this.ctx.storage.sql);
    // destroy() does not stop a running answer.
    this.abortAllRequests();
    for (const connection of this.getConnections()) connection.close(1000, "Session deleted");
  }

  /**
   * The IDs come as a parameter: their table is already empty. A search that was still running stays counted at its
   * estimate, because the calls in flight are paid for too.
   */
  async eraseSession(searchIds: string[]): Promise<void> {
    if (searchIds.length > 0) {
      try {
        // Deleting an instance also stops it.
        await this.env.SearchWorkflow.deleteBatch(searchIds);
      } catch {
        console.error("Search cleanup failed");
      }
    }
    await this.destroy();
  }

  /**
   * Takes the bytes of a PDF or pasted text, and starts the first search. Runs here and not in the Worker, which has
   * only 10 ms of CPU.
   */
  async saveResume(input: ArrayBuffer | string): Promise<SaveResumeStatus> {
    if (this.hasResume()) return "exists";

    let result: ResumeResult;
    try {
      result = await readResume(typeof input === "string" ? input : new Blob([input]), this.env.AI);
    } catch (error) {
      console.error("PDF conversion failed:", error instanceof Error ? error.name : "unknown");
      return "unavailable";
    }
    if ("rejected" in result) return result.rejected;

    // During the conversion the session can be deleted, or a parallel upload can finish first.
    if (this.sql`SELECT 1 FROM meta`.length === 0) return "gone";
    if (this.hasResume()) return "exists";
    this.sql`INSERT INTO resume (id, text) VALUES (1, ${result.text})`;
    // The resume is saved even if the search is refused: the user can start it later.
    await this.startSearch();
    return "ok";
  }

  async getResults(): Promise<ResultsResponse> {
    await this.closeDeadSearch();
    return this.readResults();
  }

  /** The messages sent while a client was not connected are lost, so a new connection gets the current state. */
  override onConnect(connection: Connection) {
    connection.send(this.resultsMessage());
  }

  /** Every search starts here. A wish changes the choice of vacancies for this search only. */
  async startSearch(wish = ""): Promise<StartSearchStatus> {
    const { sql } = this.ctx.storage;
    await this.closeDeadSearch();
    // No await between these checks and the insert: a parallel start must find the row.
    if (!this.hasResume()) return "no_resume";
    if (readRunningSearch(sql)) return "running";
    const today = utcDay();
    if (countSearches(sql, today) >= SESSION_SEARCHES_PER_DAY) return "session_limit";
    // Saved before the Workflow is created: a crash in between must not leave an unknown instance.
    const id = crypto.randomUUID();
    insertSearch(sql, id, today, wish);
    this.isStartingSearch = true;
    try {
      if (!(await this.limits.reserve(id, SEARCH_RESERVED_NEURONS))) {
        deleteSearch(sql, id);
        return "app_limit";
      }
      // The session was deleted during the call to Limits.
      if (!readSearch(sql, id)) {
        await this.limits.release(id);
        return "no_resume";
      }
      await this.runWorkflow("SearchWorkflow", {}, { id, agentBinding: "SessionAgent" });
    } catch (error) {
      console.error("Search start failed:", error instanceof Error ? error.name : "unknown");
      deleteSearch(sql, id);
      // If Limits is down, the estimate stays counted until the end of the day.
      await this.limits.release(id).catch(() => {});
      return "unavailable";
    } finally {
      this.isStartingSearch = false;
      // Also after a failure: a client that connected during the start has seen a running search.
      this.broadcastResults();
    }
    return "started";
  }

  /** The Workflow is not terminated: its last steps do nothing, and then it settles the neurons that were spent. */
  cancelSearch(): void {
    const search = readRunningSearch(this.ctx.storage.sql);
    if (search) this.stopSearch(search.id, "cancelled");
  }

  // The steps of SearchWorkflow, in their order. A step can be repeated, and it can arrive when the search has ended
  // or the session is deleted. `busy` and network errors are thrown, so that the Workflow retries the step.

  /** Returns the number of batches to rank. */
  async loadVacancies(searchId: string): Promise<number> {
    const { sql } = this.ctx.storage;
    if (readSearch(sql, searchId)?.status !== "running") return 0;
    const jobs = await fetchJobs();
    const search = readSearch(sql, searchId);
    if (search?.status !== "running") return 0;

    const openIds = jobs.map(({ id }) => id);
    updateClosed(sql, openIds);
    const skipIds = search.wish ? readEvaluatedIds(sql) : new Set(readRanking(sql, "").map(({ id }) => id));
    const batches = splitIntoBatches(jobs, skipIds);
    const total = batches.flat().length;
    saveVacancies(sql, openIds, batches);
    startStage(sql, searchId, "ranking", total);
    console.log(`${searchLabel(searchId)}: ${total} vacancies to rank`);
    this.broadcastResults();
    return batches.length;
  }

  stopWithoutVacancies(searchId: string): void {
    this.stopSearch(searchId, "no_list");
  }

  async rankVacancies(searchId: string, batchNo: number): Promise<StepStatus> {
    const startedAt = Date.now();
    const { sql } = this.ctx.storage;
    const search = readSearch(sql, searchId);
    if (search?.status !== "running") return "gone";
    const batch = readBatch(sql, batchNo, search.wish);
    if (batch.length === 0) return "ok";

    const result = await rankBatch(this.models(), this.readResume(), batch, search.wish);
    if (result.status !== "ok") return this.refuseStep(searchId, result.status);
    // Both only update rows, so nothing is stored if the session was deleted during the call.
    addNeurons(sql, searchId, result.neurons);
    saveRanking(sql, result.value, search.wish);
    saveRetrying(sql, searchId, false);
    this.logProgress(searchId, "ranking", startedAt);
    this.broadcastResults();
    return "ok";
  }

  /** Returns the IDs of the vacancies to evaluate. */
  pickVacancies(searchId: string): number[] {
    const { sql } = this.ctx.storage;
    const search = readSearch(sql, searchId);
    if (search?.status !== "running") return [];

    const ranking = readRanking(sql, search.wish);
    if (ranking.length === 0) {
      this.stopSearch(searchId, "not_ranked");
      return [];
    }
    const ids = pickCandidates(ranking, readEvaluatedIds(sql), this.vacanciesPerSearch);
    startStage(sql, searchId, "evaluating", ids.length);
    console.log(`${searchLabel(searchId)}: ${ids.length} vacancies to evaluate`);
    this.broadcastResults();
    return ids;
  }

  async evaluateVacancy(searchId: string, vacancyId: number): Promise<StepStatus> {
    const startedAt = Date.now();
    const { sql } = this.ctx.storage;
    const search = readSearch(sql, searchId);
    if (search?.status !== "running") return "gone";
    if (isEvaluated(sql, search.number, vacancyId)) return "ok";

    const description = await fetchDescription(vacancyId);
    // Another step could have used up the quota during the request.
    if (readSearch(sql, searchId)?.status !== "running") return "gone";
    if (description === null) {
      this.failVacancy(searchId, vacancyId);
      return "failed";
    }

    const vacancy = readVacancy(sql, vacancyId);
    const result = await evaluateVacancy(this.models(), this.readResume(), { title: vacancy.title, description });
    addNeurons(sql, searchId, result.neurons);
    if (result.status !== "ok" && result.status !== "failed") return this.refuseStep(searchId, result.status);
    // Stored also when the search has been stopped during the call: the neurons are spent.
    if (!readSearch(sql, searchId)) return "gone";
    saveEvaluation(sql, search.number, vacancy, result);
    saveRetrying(sql, searchId, false);
    this.logProgress(searchId, "evaluating", startedAt);
    this.broadcastResults();
    return result.status;
  }

  /** The vacancy counts as done in this search, and the next one tries it again. */
  failVacancy(searchId: string, vacancyId: number): void {
    const { sql } = this.ctx.storage;
    const search = readSearch(sql, searchId);
    if (search?.status !== "running") return;
    saveEvaluation(sql, search.number, readVacancy(sql, vacancyId), { status: "failed" });
    saveRetrying(sql, searchId, false);
    this.broadcastResults();
  }

  override async onWorkflowComplete(_workflowName: string, searchId: string): Promise<void> {
    const { sql } = this.ctx.storage;
    const search = readSearch(sql, searchId);
    if (!search) return;
    const isShown = search.number === 1 || readTopResults(sql).some(({ isNew }) => isNew);
    const message = doneMessage(search, countFailed(sql, search.number), this.vacanciesPerSearch, isShown);
    if (closeSearch(sql, searchId, "done", message)) {
      console.log(`${searchLabel(searchId)}: done, ${Math.round(search.neurons)} neurons`);
    }
    this.broadcastResults();
    await this.limits.settle(searchId, search.neurons);
  }

  // The default handler logs the error message.
  override async onWorkflowError(_workflowName: string, searchId: string): Promise<void> {
    const search = readSearch(this.ctx.storage.sql, searchId);
    if (!search) return;
    this.stopSearch(searchId, "interrupted");
    await this.limits.settle(searchId, search.neurons);
  }

  /** Replaced in tests. */
  models(): Models {
    return workersAi(this.ai, resolveModelIds(this.env));
  }

  /** Replaced in tests. */
  chatModel(): LanguageModel {
    return workersAiChat(this.ai, resolveModelIds(this.env));
  }

  private get ai(): Ai {
    const { AI, OLLAMA_MODEL } = this.env;
    return OLLAMA_MODEL ? withOllama() : AI;
  }

  private get vacanciesPerSearch(): number {
    return Number(this.env.VACANCIES_PER_SEARCH);
  }

  private refuseStep(searchId: string, status: "busy" | "quota"): StepStatus {
    if (status === "busy") {
      console.warn(`${searchLabel(searchId)}: the model is busy`);
      saveRetrying(this.ctx.storage.sql, searchId, true);
      this.broadcastResults();
      throw new Error("Workers AI is busy");
    }
    this.stopSearch(searchId, "quota");
    return status;
  }

  /** The neurons are settled when the Workflow ends: the calls that are already running still add to them. */
  private stopSearch(searchId: string, reason: keyof typeof STOP_MESSAGES) {
    if (closeSearch(this.ctx.storage.sql, searchId, "stopped", STOP_MESSAGES[reason])) {
      console.log(`${searchLabel(searchId)}: stopped (${reason})`);
    }
    this.broadcastResults();
  }

  private logProgress(searchId: string, stage: "ranking" | "evaluating", startedAt: number) {
    const { sql } = this.ctx.storage;
    const state = readSearchState(sql);
    // A late answer: the stored numbers already belong to the next stage or to another search.
    if (readRunningSearch(sql)?.id !== searchId || state?.stage !== stage) return;
    const action = stage === "ranking" ? "ranked" : "evaluated";
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    console.log(`${searchLabel(searchId)}: ${action} ${state.done} of ${state.total}, ${seconds} s`);
  }

  /** onWorkflowError() is not guaranteed, so a search marked as running can have a dead Workflow. */
  private async closeDeadSearch() {
    const search = readRunningSearch(this.ctx.storage.sql);
    // While a search is starting, its Workflow does not exist yet.
    if (!search || this.isStartingSearch) return;
    if (!(await this.isWorkflowAlive(search.id))) await this.onWorkflowError("SearchWorkflow", search.id);
  }

  private async isWorkflowAlive(id: string): Promise<boolean> {
    try {
      const { status } = await this.getWorkflowStatus("SearchWorkflow", id);
      return !["errored", "terminated", "complete"].includes(status);
    } catch (error) {
      // After any other failure the state is unknown, and a second search must not start.
      return !(error instanceof Error && error.message.includes("instance.not_found"));
    }
  }

  private readResults(): ResultsResponse {
    const { sql } = this.ctx.storage;
    return { hasResume: this.hasResume(), search: readSearchState(sql), results: readTopResults(sql) };
  }

  /** Send it without an `await` in between: it would arrive after a newer one. */
  private resultsMessage(): string {
    return JSON.stringify({ type: "results", ...this.readResults() } satisfies ResultsMessage);
  }

  private broadcastResults() {
    this.broadcast(this.resultsMessage());
  }

  /**
   * Counts a message once per `requestId`. Every answer spends neurons, so each one needs its own `reservationId`:
   * not `requestId`, which the client chooses and could repeat to get answers for free.
   */
  async reserveMessage(
    { requestId, continuation }: Pick<OnChatMessageOptions, "requestId" | "continuation">,
    reservationId: string,
  ): Promise<"ok" | LimitRefusal> {
    const today = utcDay();
    this.sql`DELETE FROM counted_messages WHERE day < ${today}`;
    const counted = this.sql<{ request_id: string }>`SELECT request_id FROM counted_messages`;
    // A continuation belongs to a message that is already counted.
    const isNew = !continuation && !counted.some((row) => row.request_id === requestId);
    if (isNew) {
      if (counted.length >= SESSION_MESSAGES_PER_DAY) return "session_limit";
      // Counted before the call to Limits: parallel requests run during that await.
      this.sql`INSERT INTO counted_messages (request_id, day) VALUES (${requestId}, ${today})`;
    }

    let refusal: LimitRefusal = "app_limit";
    try {
      if (await this.limits.reserve(reservationId, MESSAGE_RESERVED_NEURONS)) return "ok";
    } catch (error) {
      console.error("Message reservation failed:", error instanceof Error ? error.name : "unknown");
      refusal = "unavailable";
    }
    if (isNew) this.sql`DELETE FROM counted_messages WHERE request_id = ${requestId}`;
    return refusal;
  }

  /** Only for a session that has a resume. */
  private readResume(): string {
    return this.ctx.storage.sql.exec<{ text: string }>("SELECT text FROM resume").one().text;
  }

  private hasResume(): boolean {
    return this.sql`SELECT 1 FROM resume`.length > 0;
  }

  private get limits() {
    return this.env.Limits.getByName("app");
  }

  private async issueToken(): Promise<string> {
    const token = randomSecret();
    const hash = await hashToken(token);
    const now = Date.now();
    this.sql`DELETE FROM tokens WHERE expires_at <= ${now}`;
    this.sql`INSERT INTO tokens (hash, expires_at) VALUES (${hash}, ${now + TOKEN_TTL_MS})`;
    return token;
  }

  /** Also called for a regeneration, and again when an interrupted answer is recovered. */
  override async onChatMessage(_onFinish: unknown, options: OnChatMessageOptions) {
    // A WebSocket can stay open for days without a new token check.
    const updated = this.sql`UPDATE meta SET last_active_at = ${Date.now()} RETURNING id`;
    if (updated.length === 0) return;

    // The SDK sends the text of a thrown error to the client and stores nothing.
    if (!this.hasResume()) throw new Error(MESSAGE_REFUSALS.no_resume);
    // The question is the last message. If it is not there, it was invalid: an older one must not be answered instead.
    if (!options.continuation && this.messages.at(-1)?.role !== "user") throw new Error(MESSAGE_REFUSALS.bad_length);
    // Read before the reservation, during which the session can be deleted.
    const resume = this.readResume();
    const reservationId = crypto.randomUUID();
    const status = await this.reserveMessage(options, reservationId);
    if (status !== "ok") throw new Error(MESSAGE_REFUSALS[status]);

    return streamAnswer({
      model: this.chatModel(),
      resume,
      vacancies: listVacancies(this.ctx.storage.sql),
      messages: this.messages,
      tools: chatTools(this.ctx.storage.sql, (wish) => this.startSearch(wish)),
      abortSignal: options.abortSignal,
      onEnd: (neurons) => this.limits.settle(reservationId, neurons),
    });
  }

  // The default handler logs the whole error, which can carry the resume and the messages.
  override onError(connectionOrError: unknown, error: unknown = connectionOrError) {
    console.error("Agent error:", error instanceof Error ? error.name : "unknown");
  }

  /**
   * Runs after every stored message. The SDK stores a request before it calls onChatMessage(), and does not always call
   * it: a changed client could store any number of messages of any size. `maxPersistedMessages` applies only after an
   * answer, and only to the current branch.
   */
  private async limitHistory(change: SessionChangeEvent) {
    if (change.type !== "append") return;
    const { message } = change;
    // The public methods read one branch at a time, the table has all of them.
    const extra =
      message.role === "user" && !isValidMessage(message)
        ? [message]
        : this.sql<{ id: string }>`SELECT id FROM cf_agents_session_messages
            ORDER BY seq DESC LIMIT -1 OFFSET ${CHAT_STORED_MESSAGES}`;
    if (extra.length > 0) await this.sessions.session().deleteMessages(extra.map(({ id }) => id));
  }
}

/** For the logs: searches of different sessions run in parallel. Never the agent name, which is the session ID. */
function searchLabel(searchId: string): string {
  return `search ${searchId.slice(0, 8)}`;
}

/** `isShown`: at least one of the found vacancies is on the page, which has only the top 10. */
function doneMessage({ total, wish }: Search, failed: number, limit: number, isShown: boolean): string {
  if (total === 0) return `No new vacancies match your ${wish ? "wish" : "resume"}.`;
  const messages: string[] = [];
  if (failed > 0) messages.push(`${failed} of ${total} vacancies could not be evaluated.`);
  else if (wish && total < limit) messages.push(`Few new vacancies match your wish: ${total}.`);
  if (failed < total && !isShown) messages.push("None of the new ones is in your top 10. Ask about them in the chat.");
  return messages.join(" ");
}
