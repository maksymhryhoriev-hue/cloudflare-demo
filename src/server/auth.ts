import { PASSWORD_HASH_ITERATIONS, SESSION_TTL_MS } from "./config";

const encoder = new TextEncoder();

/** Returns the session ID from the cookie, or nothing if the cookie is absent or not signed by this Worker. */
export async function readSessionId(request: Request, secret: string): Promise<string | undefined> {
  const [, id, signature] =
    request.headers.get("Cookie")?.match(/(?:^|; )session=([0-9a-f-]{36})\.([\w-]{43})(?:;|$)/) ?? [];
  if (!id || !signature) return undefined;

  const key = await signingKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, Buffer.from(signature, "base64url"), encoder.encode(id));
  return valid ? id : undefined;
}

export async function sessionCookie(sessionId: string, secret: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await signingKey(secret), encoder.encode(sessionId));
  const value = `${sessionId}.${Buffer.from(signature).toString("base64url")}`;
  return `session=${value}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Strict`;
}

function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export function randomSecret(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** A fast hash is enough for a token: unlike a password, 256 random bits cannot be guessed. */
export async function hashToken(token: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode(token))).toString("base64url");
}

export async function hashPassword(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations: PASSWORD_HASH_ITERATIONS },
    key,
    256,
  );
  return Buffer.from(bits).toString("base64url");
}

/** Compares two hashes of the same length in constant time. */
export function sameHash(a: string, b: string): boolean {
  return crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
}
