import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_NEURONS_PER_DAY,
  MESSAGE_RESERVED_NEURONS,
  SESSION_MESSAGES_PER_DAY,
} from "../src/server/config";
import { Limits } from "../src/server/limits";

// The instance SessionAgent uses. The tests share it, so each one starts with an empty budget.
const limits = env.Limits.getByName("app");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-01T12:00:00Z") });
  await runInDurableObject(limits, (_, { storage }) => void storage.sql.exec("DELETE FROM reservations"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Finds out what is left by taking all of it, so it is the last step of a test. */
async function expectNeuronsLeft(neurons: number) {
  expect(await limits.reserve("one too many", neurons + 1)).toBe(false);
  expect(await limits.reserve("all that is left", neurons)).toBe(true);
}

describe("Limits", () => {
  it("reserves up to the budget and not above it", async () => {
    expect(await limits.reserve("a", APP_NEURONS_PER_DAY - 100)).toBe(true);
    expect(await limits.reserve("b", 101)).toBe(false);
    expect(await limits.reserve("c", 100)).toBe(true);
  });

  it("replaces the estimate with a smaller actual usage", async () => {
    await limits.reserve("a", 1_000);
    await limits.settle("a", 600.5);
    await expectNeuronsLeft(APP_NEURONS_PER_DAY - 600.5);
  });

  it("counts an actual usage above the estimate and the budget", async () => {
    await limits.reserve("a", 100);
    await limits.reserve("b", 1_000);
    await limits.settle("a", APP_NEURONS_PER_DAY);
    expect(await limits.reserve("c", 1)).toBe(false);

    // The excess over the budget is remembered, not cut off.
    await limits.settle("b", 0);
    expect(await limits.reserve("c", 1)).toBe(false);
  });

  it("gives a released reservation back", async () => {
    await limits.reserve("a", 1_000);
    await limits.release("a");
    await expectNeuronsLeft(APP_NEURONS_PER_DAY);
  });

  it("changes nothing when a call is repeated with the same ID", async () => {
    await limits.reserve("settled", 1_000);
    await limits.reserve("settled", 1_000);
    await limits.settle("settled", 600);
    await limits.settle("settled", 700);
    await limits.release("settled");
    expect(await limits.reserve("settled", 1_000)).toBe(true);

    await limits.reserve("released", 1_000);
    await limits.release("released");
    await limits.release("released");
    await limits.settle("released", 500);

    await expectNeuronsLeft(APP_NEURONS_PER_DAY - 600);
  });

  it("starts every UTC day with a full budget and forgets the old one", async () => {
    vi.setSystemTime("2027-03-01T23:59:59Z");
    await limits.reserve("before midnight", APP_NEURONS_PER_DAY);
    expect(await limits.reserve("too much", 1)).toBe(false);

    vi.setSystemTime("2027-03-02T00:00:00Z");
    expect(await limits.reserve("after midnight", 1_000)).toBe(true);

    const ids = await runInDurableObject(limits, (_, { storage }) =>
      storage.sql.exec("SELECT id FROM reservations").toArray(),
    );
    expect(ids).toEqual([{ id: "after midnight" }]);
  });

  it.each(["before", "after"])(
    "does not charge the new day for a reservation of the old one, settled %s the first new reservation",
    async (order) => {
      await limits.reserve("old", 1_000);
      vi.setSystemTime("2027-03-02T00:00:00Z");

      if (order === "before") await limits.settle("old", 900);
      await limits.reserve("new", 200);
      if (order === "after") await limits.settle("old", 900);

      await expectNeuronsLeft(APP_NEURONS_PER_DAY - 200);
    },
  );
});

describe("message limits of a session", () => {
  const newSession = () => getAgentByName(env.SessionAgent, crypto.randomUUID());
  type Session = Awaited<ReturnType<typeof newSession>>;

  const reserveMessage = (session: Session, requestId: string = crypto.randomUUID()) =>
    session.reserveMessage({ requestId }, crypto.randomUUID());
  const reserveContinuation = (session: Session) =>
    session.reserveMessage({ requestId: crypto.randomUUID(), continuation: true }, crypto.randomUUID());

  async function useUpMessages(session: Session, count = SESSION_MESSAGES_PER_DAY) {
    for (let i = 0; i < count; i++) expect(await reserveMessage(session)).toBe("ok");
    expect(await reserveMessage(session)).toBe("session_limit");
  }

  it("limits the messages of one session, not of another one, and not the continuations", async () => {
    const session = await newSession();
    await useUpMessages(session);

    expect(await reserveContinuation(session)).toBe("ok");
    expect(await reserveMessage(await newSession())).toBe("ok");
    await expectNeuronsLeft(APP_NEURONS_PER_DAY - (SESSION_MESSAGES_PER_DAY + 2) * MESSAGE_RESERVED_NEURONS);
  });

  it("counts a repeated message once, but reserves neurons for each answer", async () => {
    const session = await newSession();
    for (let i = 0; i < 3; i++) expect(await reserveMessage(session, "repeated")).toBe("ok");
    await useUpMessages(session, SESSION_MESSAGES_PER_DAY - 1);

    expect(await reserveMessage(session, "repeated")).toBe("ok");
    await expectNeuronsLeft(APP_NEURONS_PER_DAY - (SESSION_MESSAGES_PER_DAY + 3) * MESSAGE_RESERVED_NEURONS);
  });

  it("does not count a message that the application limit refuses", async () => {
    const session = await newSession();
    await limits.reserve("others", APP_NEURONS_PER_DAY);
    expect(await reserveMessage(session)).toBe("app_limit");
    expect(await reserveContinuation(session)).toBe("app_limit");

    await limits.release("others");
    await useUpMessages(session);
  });

  it("keeps a counted message when the application limit refuses its repetition", async () => {
    const session = await newSession();
    await reserveMessage(session, "repeated");
    await limits.reserve("others", APP_NEURONS_PER_DAY - MESSAGE_RESERVED_NEURONS);
    expect(await reserveMessage(session, "repeated")).toBe("app_limit");

    await limits.release("others");
    await useUpMessages(session, SESSION_MESSAGES_PER_DAY - 1);
  });

  it("does not count a message when Limits fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const session = await newSession();
    vi.spyOn(Limits.prototype, "reserve").mockImplementationOnce(() => {
      throw new Error("Limits is down");
    });
    expect(await reserveMessage(session)).toBe("unavailable");

    await useUpMessages(session);
  });

  it("gives the last place of a session to one of the parallel messages", async () => {
    const session = await newSession();
    for (let i = 1; i < SESSION_MESSAGES_PER_DAY; i++) await reserveMessage(session);

    // Inside the object the calls do interleave at the call to Limits.
    const statuses = await runInDurableObject(session, (agent) =>
      Promise.all(["a", "b", "c"].map((id) => agent.reserveMessage({ requestId: id }, id))),
    );

    expect(statuses).toEqual(["ok", "session_limit", "session_limit"]);
    await expectNeuronsLeft(APP_NEURONS_PER_DAY - SESSION_MESSAGES_PER_DAY * MESSAGE_RESERVED_NEURONS);
  });

  it("gives the last neurons to one of the parallel sessions", async () => {
    const sessions = await Promise.all([newSession(), newSession(), newSession()]);
    await limits.reserve("others", APP_NEURONS_PER_DAY - MESSAGE_RESERVED_NEURONS);

    const statuses = await Promise.all(sessions.map((session) => reserveMessage(session)));
    expect(statuses.sort()).toEqual(["app_limit", "app_limit", "ok"]);
  });

  it("starts every UTC day with a new limit", async () => {
    const session = await newSession();
    await useUpMessages(session);

    vi.setSystemTime("2027-03-02T00:00:00Z");
    await useUpMessages(session);
  });
});
