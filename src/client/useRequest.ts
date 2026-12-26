import { useState } from "react";

/** Runs one request at a time for a form or a screen and keeps its state. */
export function useRequest() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function run(action: () => Promise<void>): Promise<void> {
    setPending(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Something went wrong. Try again.");
    } finally {
      setPending(false);
    }
  }

  return { pending, error, run };
}
