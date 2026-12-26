import { MAX_MESSAGE_CHARS, SESSION_MESSAGES_PER_DAY, SESSION_SEARCHES_PER_DAY } from "./config";
import type { MessageRefusal, StartSearchStatus } from "./session-agent";

const APP_LIMIT = "The application has reached its AI limit for today. Try again after 00:00 UTC.";
const NO_RESUME = "Upload your resume first.";

export const SEARCH_REFUSALS: Record<Exclude<StartSearchStatus, "started">, [status: number, error: string]> = {
  no_resume: [409, NO_RESUME],
  running: [409, "A search is already running. Wait for its results."],
  session_limit: [429, `You have used all ${SESSION_SEARCHES_PER_DAY} searches for today. Try again after 00:00 UTC.`],
  app_limit: [429, APP_LIMIT],
  unavailable: [503, "The search could not be started. Try again."],
};

export const MESSAGE_REFUSALS: Record<MessageRefusal, string> = {
  no_resume: NO_RESUME,
  bad_length: `A message must have from 1 to ${MAX_MESSAGE_CHARS.toLocaleString("en")} characters.`,
  session_limit: `You have used all ${SESSION_MESSAGES_PER_DAY} messages for today. Try again after 00:00 UTC.`,
  app_limit: APP_LIMIT,
  unavailable: "The chat is unavailable right now. Try again.",
};
