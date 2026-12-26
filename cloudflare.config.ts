import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "job-match-agent",
  entrypoint,
  compatibilityDate: "2026-12-17",
  compatibilityFlags: ["nodejs_compat"],
  assets: { runWorkerFirst: ["/api/*"] },
  exports: {
    SessionAgent: exports.durableObject({ storage: "sqlite" }),
    Limits: exports.durableObject({ storage: "sqlite" }),
    SearchWorkflow: exports.workflow({ name: "job-match-agent-search" }),
  },
  observability: { enabled: true, redactQueryString: true },
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      AI: bindings.ai({ dev: { remote: true } }),
      // Not ctx.exports: the Agents SDK looks up the agent and the Workflow by the names of env bindings.
      SessionAgent: bindings.durableObject({ worker, exportName: "SessionAgent" }),
      Limits: bindings.durableObject({ worker, exportName: "Limits" }),
      SearchWorkflow: bindings.workflow({ worker, name: "job-match-agent-search", exportName: "SearchWorkflow" }),
      AUTH_RATE_LIMIT: bindings.rateLimit({ namespace: "1001", simple: { limit: 10, period: 60 } }),
      SESSION_SECRET: bindings.secret(),
      // A smaller number saves neurons in a test. The dev server takes both from .dev.vars, see vite.config.ts.
      VACANCIES_PER_SEARCH: bindings.text(process.env.VACANCIES_PER_SEARCH ?? "20"),
      // Only for local development: the Ollama model to use instead of all models on Workers AI.
      OLLAMA_MODEL: bindings.text(process.env.OLLAMA_MODEL ?? ""),
    },
  },
});
