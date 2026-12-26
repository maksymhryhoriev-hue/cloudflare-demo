export const MODELS = {
  ranking: {
    id: "@cf/cloudflare/clef-flash",
    // The `model` field that the input of clef requires.
    selector: "clef-flash",
    // From the Workers AI price list, output is free. `usage` of this model has tokens but no neurons.
    neuronsPerInputToken: 3_455 / 1_000_000,
    // The limit of clef for one request.
    maxQuestions: 64,
    // Only for a chat model that replaces clef. 64 ratings take about 570 tokens.
    maxOutputTokens: 1_000,
    // Not 0, for the same reason as in the evaluation.
    temperature: 0.2,
  },
  evaluation: {
    id: "@cf/google/gemma-4-26b-a4b-it",
    maxOutputTokens: 1_000,
    // Not 0: a second request after an invalid answer would get the same one.
    temperature: 0.2,
  },
  chat: {
    id: "@cf/google/gemma-4-26b-a4b-it",
    maxOutputTokens: 800,
    temperature: 0.2,
  },
};

export type ModelIds = Record<keyof typeof MODELS, string>;

/** Marks the ID of a local model: `createAI` rejects an ID without a slash. */
export const OLLAMA_PREFIX = "ollama/";

/** The models that will really be called. */
export function resolveModelIds({ OLLAMA_MODEL }: { OLLAMA_MODEL: string }): ModelIds {
  const local = OLLAMA_MODEL && OLLAMA_PREFIX + OLLAMA_MODEL;
  return {
    ranking: local || MODELS.ranking.id,
    evaluation: local || MODELS.evaluation.id,
    chat: local || MODELS.chat.id,
  };
}

export const RANKING_MIN_PROBABILITY = 0.5;
export const SEARCH_CONCURRENCY = 5;
export const TOP_RESULTS = 10;

export const SESSION_SEARCHES_PER_DAY = 2;
export const SESSION_MESSAGES_PER_DAY = 20;
export const APP_NEURONS_PER_DAY = 9_000;
export const SEARCH_RESERVED_NEURONS = 1_400;
export const MESSAGE_RESERVED_NEURONS = 200;

export const MAX_RESUME_CHARS = 10_000;
export const MAX_PDF_BYTES = 2 * 1024 * 1024;
export const MAX_JSON_BYTES = 4 * 1024;

export const MAX_MESSAGE_CHARS = 2_000;
// With the ID, the escapes and everything else that a client can add.
export const MAX_MESSAGE_JSON_CHARS = 10_000;
export const CHAT_HISTORY_MESSAGES = 10;
// Includes the last step, which only answers.
export const MAX_TOOL_STEPS = 4;
export const CHAT_LISTED_RESULTS = 50;
export const CHAT_DESCRIPTION_CHARS = 4_000;
export const CHAT_STORED_MESSAGES = 100;
export const CHAT_STALL_TIMEOUT_MS = 60_000;

export const MIN_PASSWORD_CHARS = 8;
export const MAX_PASSWORD_CHARS = 128;
export const PASSWORD_HASH_ITERATIONS = 100_000;
export const MAX_LOGIN_ATTEMPTS = 5;
export const LOGIN_BLOCK_MS = 15 * 60 * 1000;
export const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
