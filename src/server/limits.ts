import { DurableObject } from "cloudflare:workers";
import { APP_NEURONS_PER_DAY } from "./config";

/**
 * The daily neuron budget of the whole application, one instance for all sessions.
 * A reservation belongs to the UTC day on which it was made. If it is settled after midnight, that day is already
 * closed and the new one is not charged.
 */
export class Limits extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // `neurons` is the estimate until the reservation is settled, then the actual usage.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY,
      day TEXT NOT NULL,
      neurons REAL NOT NULL,
      settled INTEGER NOT NULL DEFAULT 0
    )`);
  }

  /** Returns false if the estimate does not fit into what is left for today. */
  reserve(id: string, estimate: number): boolean {
    const { sql } = this.ctx.storage;
    const today = utcDay();
    sql.exec("DELETE FROM reservations WHERE day < ?", today);
    if (sql.exec("SELECT 1 FROM reservations WHERE id = ?", id).toArray().length > 0) return true;

    const { used } = sql.exec<{ used: number }>("SELECT TOTAL(neurons) AS used FROM reservations").one();
    if (used + estimate > APP_NEURONS_PER_DAY) return false;
    sql.exec("INSERT INTO reservations (id, day, neurons) VALUES (?, ?, ?)", id, today, estimate);
    return true;
  }

  /** Counts the actual usage even if it is above the estimate and the budget: the neurons are already spent. */
  settle(id: string, actual: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE reservations SET neurons = ?, settled = 1 WHERE id = ? AND settled = 0",
      actual,
      id,
    );
  }

  /** For work that did not start. A settled reservation stays: its neurons are spent. */
  release(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE id = ? AND settled = 0", id);
  }
}

export function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}
