import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchDescription, fetchJobs } from "../src/server/jobs";
import fixture from "./fixtures/jobs.json";

const fetchMock = vi.fn<typeof fetch>();
const [firstJob, ...otherJobs] = fixture.list.jobs;

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe("fetchJobs", () => {
  it("reads the vacancy list", async () => {
    fetchMock.mockResolvedValue(Response.json(fixture.list));

    expect(await fetchJobs()).toEqual([
      {
        id: 8420352,
        title: "Account Executive, Commercial",
        url: "https://boards.greenhouse.io/cloudflare/jobs/8420352?gh_jid=8420352",
        department: "Sales",
        locations: ["Amsterdam, Netherlands"],
        workFormat: "Hybrid",
        publishedAt: "2026-12-15T11:14:49-05:00",
      },
      {
        id: 8476821,
        title: "Principal Forward Deployed Engineer",
        url: "https://boards.greenhouse.io/cloudflare/jobs/8476821?gh_jid=8476821",
        department: "Engineering, Sales",
        locations: ["Austin, US", "Denver, CO", "New York, NY", "San Francisco, CA"],
        workFormat: "Distributed; Hybrid",
        publishedAt: "2026-12-22T12:23:51-05:00",
      },
      {
        id: 8159206,
        title: "Network Security Engineer",
        url: "https://boards.greenhouse.io/cloudflare/jobs/8159206?gh_jid=8159206",
        department: "Customer Support",
        locations: ["Lisbon, Portugal"],
        workFormat: "Hybrid",
        publishedAt: "2026-09-02T08:58:38-04:00",
      },
    ]);
  });

  it.each([
    ["absent", { metadata: undefined, location: undefined }],
    [
      "null",
      {
        metadata: [
          { name: "Job Posting Location", value: null },
          { name: "Career Site Department", value: null },
        ],
        location: null,
      },
    ],
  ])("keeps a vacancy whose city, department and work format are %s", async (_, fields) => {
    fetchMock.mockResolvedValue(Response.json({ jobs: [{ ...firstJob, ...fields }] }));

    expect(await fetchJobs()).toMatchObject([
      { id: 8420352, department: "", locations: [], workFormat: "" },
    ]);
  });

  it("skips a malformed vacancy and keeps the rest", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValue(
      Response.json({ jobs: [{ ...firstJob, title: null }, null, ...otherJobs] }),
    );

    expect((await fetchJobs()).map((job) => job.id)).toEqual([8476821, 8159206]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    ["a server error", () => new Response("Oops", { status: 500 })],
    ["404", () => new Response("Not found", { status: 404 })],
    ["a body that is not JSON", () => new Response("<html>")],
    ["an unexpected body", () => Response.json({ error: "Oops" })],
    ["an empty list", () => Response.json({ jobs: [] })],
  ])("throws on %s", async (_, response) => {
    fetchMock.mockResolvedValue(response());

    await expect(fetchJobs()).rejects.toThrow();
  });
});

describe("fetchDescription", () => {
  it("turns the encoded HTML into readable text", async () => {
    fetchMock.mockResolvedValue(Response.json(fixture.vacancy));

    expect(await fetchDescription(8414193)).toBe(
      [
        "Responsibilities",
        "- Ensure customer satisfaction.",
        "- < 25% travel.",
        "What'll you do",
        "Compensation",
        "- For Denmark based hires: Estimated annual salary is between DKK 1,244,000 - DKK 1,711,000.",
        "Please note that applicants who progress to the offer stage of the interview process may be asked to attend an in-person interview within one of the Cloudflare Offices or Cloudflare Hubs. More details about this will be available at that stage of the interview process.",
      ].join("\n"),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs/8414193",
    );
  });

  it("returns null for a missing vacancy", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ status: 404, error: "Job not found" }, { status: 404 }),
    );

    expect(await fetchDescription(1)).toBeNull();
  });

  it("throws if the API is unavailable", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Oops", { status: 500 }));
    await expect(fetchDescription(1)).rejects.toThrow("500");

    fetchMock.mockRejectedValueOnce(new TypeError("Network connection lost"));
    await expect(fetchDescription(1)).rejects.toThrow("Network connection lost");

    fetchMock.mockResolvedValueOnce(Response.json({ id: 1 }));
    await expect(fetchDescription(1)).rejects.toThrow();
  });
});
