import type { UIMessage } from "ai";
import type { ErrorResponse, ResultsResponse, TokenResponse } from "../shared/api";

export interface Session {
  token: string;
  /** Called when the server no longer accepts the token. */
  onExpired: () => void;
}

export function createSession(password: string): Promise<string> {
  return requestToken("/api/session", password);
}

export function login(password: string): Promise<string> {
  return requestToken("/api/login", password);
}

export async function uploadResume(session: Session, resume: File | string): Promise<void> {
  const contentType = typeof resume === "string" ? "text/plain" : "application/pdf";
  await request("/api/resume", { method: "POST", headers: { "Content-Type": contentType }, body: resume }, session);
}

export async function getResults(session: Session): Promise<ResultsResponse> {
  const response = await request("/api/results", {}, session);
  return response.json();
}

export async function startSearch(session: Session): Promise<void> {
  await request("/api/search", { method: "POST" }, session);
}

export async function cancelSearch(session: Session): Promise<void> {
  await request("/api/search", { method: "DELETE" }, session);
}

export async function getMessages(session: Session): Promise<UIMessage[]> {
  const response = await request("/api/chat/get-messages", {}, session);
  return response.json();
}

/** Erases the resume, the results and the chat, and ends the session. */
export async function deleteSession(session: Session): Promise<void> {
  await request("/api/session", { method: "DELETE" }, session);
}

async function requestToken(path: string, password: string): Promise<string> {
  const response = await request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const { token }: TokenResponse = await response.json();
  return token;
}

/** Every failure is thrown as an `Error` with a text for the user. */
async function request(path: string, init: RequestInit, session?: Session): Promise<Response> {
  const headers = new Headers(init.headers);
  if (session) headers.set("Authorization", `Bearer ${session.token}`);

  const response = await fetch(path, { ...init, headers }).catch(() => {
    throw new Error("Could not reach the server. Check your connection and try again.");
  });
  if (response.ok) return response;

  if (response.status === 401) session?.onExpired();
  // An error raised outside our Worker code has no JSON body.
  const body: ErrorResponse | null = await response.json().catch(() => null);
  throw new Error(body?.error ?? `Something went wrong (error ${response.status}). Try again later.`);
}
