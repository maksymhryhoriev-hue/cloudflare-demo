import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            // Workers AI has no local version: without this, tests would call the real one.
            remoteBindings: false,
            config: true,
            // Set here, because .dev.vars of the developer would override them.
            miniflare: { bindings: { SESSION_SECRET: "test-secret", VACANCIES_PER_SEARCH: "20", OLLAMA_MODEL: "" } },
          }),
        ],
        test: { name: "workerd", include: ["test/*.test.ts"] },
      },
      {
        test: { name: "jsdom", environment: "jsdom", include: ["test/client/*.test.tsx"] },
      },
    ],
  },
});
