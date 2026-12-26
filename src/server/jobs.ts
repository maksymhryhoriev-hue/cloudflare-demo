import { z } from "zod";

const JOBS_URL = "https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs";
const TIMEOUT_MS = 10_000;

export interface Job {
  id: number;
  title: string;
  url: string;
  // Empty if Greenhouse does not give them.
  department: string;
  locations: string[];
  workFormat: string;
  publishedAt: string;
}

// Optional fields fall back to an empty value: a vacancy without a city is still worth ranking.
const jobSchema = z.object({
  id: z.int(),
  title: z.string().trim().min(1),
  absolute_url: z.url({ protocol: /^https$/ }),
  first_published: z.string().catch(""),
  // Cloudflare keeps the work format here ("Hybrid", "Distributed; Hybrid"), cities are in the metadata.
  location: z.object({ name: z.string() }).catch({ name: "" }),
  metadata: z
    .array(z.object({ name: z.string(), value: z.array(z.string()).catch([]) }))
    .catch([]),
});
const listSchema = z.object({ jobs: z.array(z.unknown()) });
const vacancySchema = z.object({ content: z.string() });

/** All open vacancies without descriptions. Throws if Greenhouse is unavailable. */
export async function fetchJobs(): Promise<Job[]> {
  const response = await fetch(JOBS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Greenhouse answered ${response.status}`);

  const { jobs: items } = listSchema.parse(await response.json());
  const jobs = items.flatMap((item) => {
    const { success, data } = jobSchema.safeParse(item);
    return success ? [toJob(data)] : [];
  });
  // An empty list would make every stored vacancy look closed.
  if (jobs.length === 0) throw new Error("Greenhouse returned no valid vacancies");
  if (jobs.length < items.length) {
    console.warn(`Skipped ${items.length - jobs.length} malformed vacancies`);
  }
  return jobs;
}

/** Description as plain text, `null` if the vacancy is closed. Throws if Greenhouse is unavailable. */
export async function fetchDescription(id: number): Promise<string | null> {
  const response = await fetch(`${JOBS_URL}/${id}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Greenhouse answered ${response.status}`);

  return htmlToText(decodeEntities(vacancySchema.parse(await response.json()).content));
}

function toJob(item: z.infer<typeof jobSchema>): Job {
  const metadata = (name: string) => item.metadata.find((field) => field.name === name)?.value ?? [];
  return {
    id: item.id,
    title: item.title,
    url: item.absolute_url,
    department: metadata("Career Site Department").join(", "),
    locations: metadata("Job Posting Location"),
    workFormat: item.location.name,
    publishedAt: item.first_published,
  };
}

// The only entities in the 542 descriptions of 2026-12-25; an unknown one stays as it is.
const ENTITIES: Record<string, string | undefined> = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
  "&amp;": "&",
};

function decodeEntities(text: string): string {
  return text.replace(/&#?\w+;/g, (entity) => ENTITIES[entity] ?? entity);
}

function htmlToText(html: string): string {
  const text = html
    .replace(/\s+/g, " ")
    .replace(/<li\b[^>]*>/g, "\n- ")
    .replace(/<\/?(?:p|div|h[1-6]|ul|ol|br|hr)\b[^>]*>/g, "\n")
    .replace(/<[^>]*>/g, "");
  // The text has its own entities, decoded after the tags are gone so that "&lt;" is not taken for a tag.
  return decodeEntities(text)
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n-\n/g, "\n- ") // <li><p>
    .replace(/ {2,}/g, " ")
    .trim();
}
