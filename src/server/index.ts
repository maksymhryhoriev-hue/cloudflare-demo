import { getAgentByName } from "agents";
import { z } from "zod";
import { readSessionId, sessionCookie } from "./auth";
import {
  LOGIN_BLOCK_MS,
  MAX_JSON_BYTES,
  MAX_PASSWORD_CHARS,
  MAX_PDF_BYTES,
  MAX_RESUME_CHARS,
  MIN_PASSWORD_CHARS,
} from "./config";
import { SEARCH_REFUSALS } from "./refusals";
import type { SaveResumeStatus, SessionAgent } from "./session-agent";

export { Limits } from "./limits";
export { SearchWorkflow } from "./search-workflow";
export { SessionAgent } from "./session-agent";

const newPasswordBody = z.object({ password: z.string().min(MIN_PASSWORD_CHARS).max(MAX_PASSWORD_CHARS) });
const loginBody = z.object({ password: z.string().max(MAX_PASSWORD_CHARS) });

const RESUME_REFUSALS: Record<Exclude<SaveResumeStatus, "ok">, [status: number, error: string]> = {
  exists: [
    409,
    "This session already has a resume. Reload the page to see its results, or start a new session for another resume.",
  ],
  gone: [401, "No session"],
  unavailable: [503, "The PDF could not be processed right now. Paste the text of your resume instead."],
  pdf_too_large: [413, `The file is larger than ${MAX_PDF_BYTES / 1024 / 1024} MB.`],
  text_too_long: [413, `The resume is longer than ${MAX_RESUME_CHARS.toLocaleString("en")} characters. Shorten it.`],
  not_pdf: [415, "The file is not a PDF. Choose a PDF file or paste the text of your resume."],
  unreadable_pdf: [
    422,
    "The PDF could not be read. It may be damaged or protected by a password. Paste the text of your resume instead.",
  ],
  no_text: [422, "No text was found. If the PDF is a scan, paste the text of your resume instead."],
};

type Agent = DurableObjectStub<SessionAgent>;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return refuse(404, "Not found");

    const route = `${request.method} ${pathname}`;
    switch (route) {
      case "GET /api/health":
        return Response.json({ status: "ok" });
      case "POST /api/session":
        return createSession(request, env);
      case "POST /api/login":
        return login(request, env);
    }

    // The agent does not check access itself, so every route below this line is private.
    const agent = await authorize(request, env);
    if (agent instanceof Response) return agent;

    switch (route) {
      case "DELETE /api/session":
        return deleteSession(agent);
      case "POST /api/resume":
        return uploadResume(request, agent);
      case "POST /api/search":
        return startSearch(agent);
      case "DELETE /api/search":
        await agent.cancelSearch();
        return new Response(null, { status: 204 });
      case "GET /api/results":
        return Response.json(await agent.getResults());
      case "GET /api/chat":
      case "GET /api/chat/get-messages":
        return forwardToAgent(request, agent);
      default:
        return refuse(404, "Not found");
    }
  },
} satisfies ExportedHandler<Env>;

async function createSession(request: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(request)) return refuse(403, "Wrong origin");
  if (!(await isWithinRateLimit(request, env))) return refuse(429, "Too many requests. Try again in a minute.");

  const body = newPasswordBody.safeParse(await readJson(request));
  if (!body.success) {
    return refuse(400, `The password must have from ${MIN_PASSWORD_CHARS} to ${MAX_PASSWORD_CHARS} characters.`);
  }

  const sessionId = crypto.randomUUID();
  const agent = await getAgentByName(env.SessionAgent, sessionId);
  return tokenResponse(await agent.createSession(body.data.password), sessionId, env);
}

async function login(request: Request, env: Env): Promise<Response> {
  const sessionId = await readSessionId(request, env.SESSION_SECRET);
  if (!sessionId) return refuse(401, "No session");
  if (!isSameOrigin(request)) return refuse(403, "Wrong origin");
  if (!(await isWithinRateLimit(request, env))) return refuse(429, "Too many requests. Try again in a minute.");

  const body = loginBody.safeParse(await readJson(request));
  if (!body.success) return refuse(400, "Enter the password.");

  const agent = await getAgentByName(env.SessionAgent, sessionId);
  const result = await agent.login(body.data.password);
  switch (result.status) {
    case "ok":
      return tokenResponse(result.token, sessionId, env);
    case "wrong_password":
      return refuse(401, "Wrong password");
    case "blocked":
      return refuse(429, `Too many wrong passwords. Try again in ${LOGIN_BLOCK_MS / 60_000} minutes.`);
    case "gone":
      return refuse(401, "No session");
  }
}

async function deleteSession(agent: Agent): Promise<Response> {
  await agent.deleteSession();
  const expiredCookie = "session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict";
  return new Response(null, { status: 204, headers: { "Set-Cookie": expiredCookie } });
}

async function uploadResume(request: Request, agent: Agent): Promise<Response> {
  const contentType = request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/pdf" && contentType !== "text/plain") {
    return refuse(415, "Send the resume as a PDF file or as plain text.");
  }

  const isPdf = contentType === "application/pdf";
  const body = await readBody(request, MAX_PDF_BYTES);
  if (!body) return refuse(...RESUME_REFUSALS[isPdf ? "pdf_too_large" : "text_too_long"]);

  const status = await agent.saveResume(isPdf ? await body.arrayBuffer() : await body.text());
  return status === "ok" ? new Response(null, { status: 202 }) : refuse(...RESUME_REFUSALS[status]);
}

async function startSearch(agent: Agent): Promise<Response> {
  const status = await agent.startSearch();
  return status === "started" ? new Response(null, { status: 202 }) : refuse(...SEARCH_REFUSALS[status]);
}

function forwardToAgent(request: Request, agent: Agent): Promise<Response> {
  // The SDK stores the URL of every WebSocket with the connection.
  const url = new URL(request.url);
  url.searchParams.delete("token");
  return agent.fetch(new Request(url, request));
}

/** Returns the agent of the session, or a refusal. */
async function authorize(request: Request, env: Env): Promise<Agent | Response> {
  const sessionId = await readSessionId(request, env.SESSION_SECRET);
  if (!sessionId) return refuse(401, "No session");

  // Browsers send no Origin with a plain GET to the same site.
  const isWebSocket = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if ((isWebSocket || request.method !== "GET") && !isSameOrigin(request)) return refuse(403, "Wrong origin");

  const token = isWebSocket
    ? new URL(request.url).searchParams.get("token")
    : request.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return refuse(401, "No token");

  const agent = await getAgentByName(env.SessionAgent, sessionId);
  return (await agent.checkToken(token)) ? agent : refuse(401, "The token is not valid");
}

/** Browsers send Origin with every POST, DELETE and WebSocket request, so a missing one is refused too. */
function isSameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}

async function isWithinRateLimit(request: Request, env: Env): Promise<boolean> {
  const { success } = await env.AUTH_RATE_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
  return success;
}

/** Returns nothing if the body is not JSON or is too large for a password. */
async function readJson(request: Request): Promise<unknown> {
  try {
    const body = await readBody(request, MAX_JSON_BYTES);
    return body && JSON.parse(await body.text());
  } catch {
    return undefined;
  }
}

/** Returns nothing if the body is over the limit. Counts the bytes itself: Content-Length may be absent. */
async function readBody(request: Request, maxBytes: number): Promise<Blob | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop cancels the rest of the body.
    if (size > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return new Blob(chunks);
}

async function tokenResponse(token: string, sessionId: string, env: Env): Promise<Response> {
  return Response.json({ token }, { headers: { "Set-Cookie": await sessionCookie(sessionId, env.SESSION_SECRET) } });
}

function refuse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}
