import type { SearchState, VacancyResult } from "../shared/api";
import { TOP_RESULTS } from "./config";
import type { Job } from "./jobs";
import type { RankedJob, RankingInput } from "./rank";
import type { Requirement } from "./score";

type Evaluation = { status: "ok"; score: number; requirements: Requirement[] } | { status: "failed" };

export interface Search {
  /** ID of the Workflow instance and of the reservation. */
  id: string;
  number: number;
  status: SearchState["status"];
  /** Vacancies of the current stage: for the evaluation, how many were picked. */
  total: number;
  /** Empty if the search has no wish. */
  wish: string;
  neurons: number;
}

type StoredEvaluation = VacancyResult & { isClosed: boolean };

// Unlike an interface, a mapped type fits the row type of SqlStorage.
type Row<T> = Pick<T, keyof T>;

const SELECT_SEARCH = "SELECT workflow_id AS id, number, status, total, wish, neurons FROM search";

export function createSearchTables(sql: SqlStorage): void {
  // `locations` and `requirements` are JSON. `batch_no` is empty for a vacancy that the latest search does not rank.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS ranking (
      job_id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      department TEXT NOT NULL,
      locations TEXT NOT NULL,
      work_format TEXT NOT NULL,
      batch_no INTEGER,
      probability REAL,
      wish_probability REAL
    );
    CREATE TABLE IF NOT EXISTS evaluations (
      job_id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      locations TEXT NOT NULL,
      status TEXT NOT NULL,
      score INTEGER,
      requirements TEXT,
      search_no INTEGER NOT NULL,
      closed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS search (
      number INTEGER PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      day TEXT NOT NULL,
      status TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'loading',
      total INTEGER NOT NULL DEFAULT 0,
      is_retrying INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      wish TEXT NOT NULL DEFAULT '',
      neurons REAL NOT NULL DEFAULT 0
    );
  `);
}

export function deleteSearchData(sql: SqlStorage): void {
  sql.exec("DELETE FROM ranking; DELETE FROM evaluations; DELETE FROM search;");
}

export function countSearches(sql: SqlStorage, day: string): number {
  return sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM search WHERE day = ?", day).one().count;
}

export function insertSearch(sql: SqlStorage, id: string, day: string, wish: string): void {
  sql.exec(
    `INSERT INTO search (number, workflow_id, day, status, wish)
      SELECT COALESCE(MAX(number), 0) + 1, ?, ?, 'running', ? FROM search`,
    id,
    day,
    wish,
  );
}

/** For a search that did not start. */
export function deleteSearch(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM search WHERE workflow_id = ?", id);
}

/** Nothing is found after the session is deleted. */
export function readSearch(sql: SqlStorage, id: string): Search | undefined {
  return sql.exec<Row<Search>>(`${SELECT_SEARCH} WHERE workflow_id = ?`, id).toArray()[0];
}

export function readRunningSearch(sql: SqlStorage): Search | undefined {
  return sql.exec<Row<Search>>(`${SELECT_SEARCH} WHERE status = 'running'`).toArray()[0];
}

/** The latest first. */
export function readSearchIds(sql: SqlStorage, limit: number): string[] {
  return sql
    .exec<{ id: string }>("SELECT workflow_id AS id FROM search ORDER BY number DESC LIMIT ?", limit)
    .toArray()
    .map(({ id }) => id);
}

/** Changes nothing and returns false if the search has already ended: the first reason stays. */
export function closeSearch(sql: SqlStorage, id: string, status: "done" | "stopped", message: string): boolean {
  const closed = sql.exec(
    `UPDATE search SET status = ?, message = ?, is_retrying = 0 WHERE workflow_id = ? AND status = 'running'
      RETURNING number`,
    status,
    message,
    id,
  );
  return closed.toArray().length > 0;
}

export function startStage(sql: SqlStorage, id: string, stage: "ranking" | "evaluating", total: number): void {
  sql.exec("UPDATE search SET stage = ?, total = ?, is_retrying = 0 WHERE workflow_id = ?", stage, total, id);
}

/** Steps run in parallel, so the mark tells only how the last of them went. */
export function saveRetrying(sql: SqlStorage, id: string, isRetrying: boolean): void {
  // A step that was running when the search ended must not mark it again.
  sql.exec("UPDATE search SET is_retrying = ? WHERE workflow_id = ? AND status = 'running'", Number(isRetrying), id);
}

export function addNeurons(sql: SqlStorage, id: string, neurons: number): void {
  sql.exec("UPDATE search SET neurons = neurons + ? WHERE workflow_id = ?", neurons, id);
}

/** Leaves only open vacancies in the ranking and assigns the batches of this search. */
export function saveVacancies(sql: SqlStorage, openIds: number[], batches: RankingInput[][]): void {
  sql.exec("DELETE FROM ranking WHERE job_id NOT IN (SELECT value FROM json_each(?))", JSON.stringify(openIds));
  sql.exec("UPDATE ranking SET batch_no = NULL, wish_probability = NULL");
  batches.forEach((batch, batchNo) => {
    for (const { id, title, url, department, locations, workFormat } of batch) {
      sql.exec(
        `INSERT INTO ranking (job_id, title, url, department, locations, work_format, batch_no)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (job_id) DO UPDATE SET batch_no = excluded.batch_no`,
        id,
        title,
        url,
        department,
        JSON.stringify(locations),
        workFormat,
        batchNo,
      );
    }
  });
}

/** The vacancies of a batch that have no probability yet. */
export function readBatch(sql: SqlStorage, batchNo: number, wish: string): RankingInput[] {
  return readVacancies(sql, `batch_no = ? AND ${probabilityColumn(wish)} IS NULL`, batchNo);
}

export function readVacancy(sql: SqlStorage, id: number): RankingInput {
  const [vacancy] = readVacancies(sql, "job_id = ?", id);
  if (!vacancy) throw new Error(`Vacancy ${id} is not in the ranking`);
  return vacancy;
}

export function saveRanking(sql: SqlStorage, ranking: RankedJob[], wish: string): void {
  for (const { id, probability } of ranking) {
    sql.exec(`UPDATE ranking SET ${probabilityColumn(wish)} = ? WHERE job_id = ?`, probability, id);
  }
}

export function readRanking(sql: SqlStorage, wish: string): RankedJob[] {
  const column = probabilityColumn(wish);
  return sql
    .exec<Row<RankedJob>>(`SELECT job_id AS id, ${column} AS probability FROM ranking WHERE ${column} IS NOT NULL`)
    .toArray();
}

/** Failed evaluations are not here: the next search tries them again. */
export function readEvaluatedIds(sql: SqlStorage): Set<number> {
  const rows = sql.exec<{ id: number }>("SELECT job_id AS id FROM evaluations WHERE status = 'ok'").toArray();
  return new Set(rows.map(({ id }) => id));
}

/** Also true if the evaluation failed in this search. */
export function isEvaluated(sql: SqlStorage, searchNo: number, jobId: number): boolean {
  const rows = sql.exec(
    "SELECT 1 FROM evaluations WHERE job_id = ? AND (status = 'ok' OR search_no = ?)",
    jobId,
    searchNo,
  );
  return rows.toArray().length > 0;
}

export function countFailed(sql: SqlStorage, searchNo: number): number {
  return sql
    .exec<{ failed: number }>(
      "SELECT COUNT(*) AS failed FROM evaluations WHERE search_no = ? AND status = 'failed'",
      searchNo,
    )
    .one().failed;
}

/** Replaces a failed evaluation of the same vacancy, but never a successful one: its neurons are already paid. */
export function saveEvaluation(
  sql: SqlStorage,
  searchNo: number,
  job: Pick<Job, "id" | "title" | "url" | "locations">,
  evaluation: Evaluation,
): void {
  const isOk = evaluation.status === "ok";
  sql.exec("DELETE FROM evaluations WHERE job_id = ? AND status = 'failed'", job.id);
  sql.exec(
    `INSERT OR IGNORE INTO evaluations (job_id, title, url, locations, status, score, requirements, search_no)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    job.id,
    job.title,
    job.url,
    JSON.stringify(job.locations),
    evaluation.status,
    isOk ? evaluation.score : null,
    isOk ? JSON.stringify(evaluation.requirements) : null,
    searchNo,
  );
}

/** A vacancy that is back in the list is open again. */
export function updateClosed(sql: SqlStorage, openIds: number[]): void {
  // One JSON parameter: a query takes at most 100 of them.
  sql.exec(
    "UPDATE evaluations SET closed = job_id NOT IN (SELECT value FROM json_each(?))",
    JSON.stringify(openIds),
  );
}

export function readTopResults(sql: SqlStorage): VacancyResult[] {
  return selectEvaluations(sql, "AND closed = 0 ORDER BY score DESC, job_id LIMIT ?", TOP_RESULTS).map(
    ({ isClosed: _, ...result }) => result,
  );
}

/** All evaluated vacancies, not only the top 10. The open ones first, the best score first. */
export function readEvaluations(sql: SqlStorage, limit: number): StoredEvaluation[] {
  return selectEvaluations(sql, "ORDER BY closed, score DESC, job_id LIMIT ?", limit);
}

export function readEvaluation(sql: SqlStorage, id: number): StoredEvaluation | undefined {
  return selectEvaluations(sql, "AND job_id = ?", id)[0];
}

/** The latest search. */
export function readSearchState(sql: SqlStorage): SearchState | null {
  type StateRow = Pick<SearchState, "status" | "stage" | "total" | "message"> &
    Pick<Search, "number" | "wish"> & { is_retrying: number };
  const [row] = sql
    .exec<StateRow>(
      "SELECT status, stage, total, message, number, wish, is_retrying FROM search ORDER BY number DESC LIMIT 1",
    )
    .toArray();
  if (!row) return null;
  const { number, wish, is_retrying, ...state } = row;
  return { ...state, done: countDone(sql, state.stage, number, wish), isRetrying: is_retrying === 1 };
}

function countDone(sql: SqlStorage, stage: SearchState["stage"], searchNo: number, wish: string): number {
  switch (stage) {
    case "loading":
      // The batches in the table still belong to the previous search.
      return 0;
    case "ranking":
      return sql
        .exec<{ done: number }>(`SELECT COUNT(${probabilityColumn(wish)}) AS done FROM ranking WHERE batch_no IS NOT NULL`)
        .one().done;
    case "evaluating":
      // The failed ones count too: the progress must reach the total.
      return sql.exec<{ done: number }>("SELECT COUNT(*) AS done FROM evaluations WHERE search_no = ?", searchNo).one()
        .done;
  }
}

/** A wish has its own ranking, the main one stays for the searches without it. */
function probabilityColumn(wish: string): string {
  return wish ? "wish_probability" : "probability";
}

function selectEvaluations(sql: SqlStorage, clause: string, value: number): StoredEvaluation[] {
  type EvaluationRow = {
    id: number;
    title: string;
    url: string;
    locations: string;
    score: number;
    requirements: string;
    closed: number;
    is_new: number;
  };
  // Nothing is new in the first search: there is nothing to compare with.
  return sql
    .exec<EvaluationRow>(
      `SELECT job_id AS id, title, url, locations, score, requirements, closed,
          search_no > 1 AND search_no = (SELECT MAX(number) FROM search) AS is_new
        FROM evaluations WHERE status = 'ok' ${clause}`,
      value,
    )
    .toArray()
    .map(({ closed, is_new, locations, requirements, ...row }) => ({
      ...row,
      isClosed: closed === 1,
      isNew: is_new === 1,
      locations: JSON.parse(locations),
      requirements: JSON.parse(requirements),
    }));
}

function readVacancies(sql: SqlStorage, condition: string, value: number): RankingInput[] {
  type VacancyRow = Omit<RankingInput, "locations"> & { locations: string };
  return sql
    .exec<VacancyRow>(
      `SELECT job_id AS id, title, url, department, locations, work_format AS workFormat
        FROM ranking WHERE ${condition}`,
      value,
    )
    .toArray()
    .map((row) => ({ ...row, locations: JSON.parse(row.locations) }));
}
