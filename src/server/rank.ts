import type { Models, ModelResult } from "./ai";
import { MAX_MESSAGE_CHARS, MODELS, RANKING_MIN_PROBABILITY } from "./config";
import type { Job } from "./jobs";

/** What the ranking needs to know about a vacancy. */
export type RankingInput = Omit<Job, "publishedAt">;

export interface RankedJob {
  id: number;
  probability: number;
}

/** Leaves out the vacancies in `skipIds`: the ranked ones, or the evaluated ones when a wish needs a new ranking. */
export function splitIntoBatches(jobs: Job[], skipIds: ReadonlySet<number>): Job[][] {
  const remaining = jobs.filter(({ id }) => !skipIds.has(id));
  const batches: Job[][] = [];
  const { maxQuestions } = MODELS.ranking;
  for (let start = 0; start < remaining.length; start += maxQuestions) {
    batches.push(remaining.slice(start, start + maxQuestions));
  }
  return batches;
}

/** Ranks one batch with one model call. A vacancy the model gave no answer for is absent from the result. */
export async function rankBatch(
  models: Models,
  resume: string,
  batch: RankingInput[],
  wish?: string,
): Promise<ModelResult<RankedJob[]>> {
  // The wish goes first: the model cuts the end of a text that is too long.
  const state = wish
    ? `What the candidate wants now: ${wish.slice(0, MAX_MESSAGE_CHARS)}\n\nResume:\n${resume}`
    : `Resume:\n${resume}`;
  const question = wish
    ? "Is this vacancy a good match for the candidate's resume, and could it give what the candidate wants now?"
    : "Is this vacancy a good match for the candidate's resume?";

  const items = Object.fromEntries(batch.map((job) => [job.id, describe(job)]));
  const result = await models.askYesNo(state, question, items);
  if (result.status !== "ok") return result;

  const ranked = batch.flatMap(({ id }) => {
    const probability = result.value[id];
    return probability === undefined ? [] : [{ id, probability }];
  });
  return { ...result, value: ranked };
}

/** IDs of the vacancies to evaluate next, the best first. */
export function pickCandidates(ranking: RankedJob[], evaluatedIds: ReadonlySet<number>, limit: number): number[] {
  return ranking
    .filter(({ id, probability }) => probability >= RANKING_MIN_PROBABILITY && !evaluatedIds.has(id))
    .sort((a, b) => b.probability - a.probability)
    .slice(0, limit)
    .map(({ id }) => id);
}

function describe({ title, department, locations, workFormat }: RankingInput): string {
  return [
    `Title: ${title}`,
    department && `Department: ${department}`,
    locations.length > 0 && `Locations: ${locations.join("; ")}`,
    workFormat && `Work format: ${workFormat}`,
  ]
    .filter(Boolean)
    .join("\n");
}
