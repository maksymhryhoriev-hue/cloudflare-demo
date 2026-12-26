import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => {
  // The plugin takes only secrets from this file, and cloudflare.config.ts reads the other settings from the environment.
  // Not for a build: these settings must not get into a deployment.
  if (command === "serve") process.loadEnvFile(".dev.vars");
  return { plugins: [react(), cloudflare()] };
});
