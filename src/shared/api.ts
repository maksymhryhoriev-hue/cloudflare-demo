import type { Requirement } from "../server/score";

/** Body of every response with an error status. The text is shown to the user. */
export interface ErrorResponse {
  error: string;
}

/** POST /api/session and POST /api/login, both with `{ password }`. */
export interface TokenResponse {
  token: string;
}

/** GET /api/results */
export interface ResultsResponse {
  hasResume: boolean;
  /** `null` if there was no search yet. */
  search: SearchState | null;
  /** The best vacancies first. */
  results: VacancyResult[];
}

export interface SearchState {
  status: "running" | "done" | "stopped";
  /** The current stage, or the one in which the search ended. */
  stage: "loading" | "ranking" | "evaluating";
  /** Vacancies of this stage. 0 of 0 if their number is not known yet or there are none. */
  done: number;
  total: number;
  /** The AI model is busy and the step will be repeated. */
  isRetrying: boolean;
  /** Why the search stopped or found nothing, otherwise empty. */
  message: string;
}

export interface VacancyResult {
  id: number;
  title: string;
  url: string;
  locations: string[];
  score: number;
  isNew: boolean;
  requirements: Requirement[];
}

/** WebSocket message: sent to a new connection and every time the search moves on. */
export type ResultsMessage = { type: "results" } & ResultsResponse;
