// Neon Auth (Better Auth) token verification for the git server (Demo 4).
//
// One verifier, two transports:
//   - browser: our own first-party `ngit_token` cookie (set by /login).
//   - git:     HTTP Basic — the JWT is the password (any username).
//
// Tokens are Better Auth JWTs: alg EdDSA (Ed25519), signed per-branch. The
// issuer and audience are the ORIGIN of the Neon Auth base URL (scheme+host,
// NOT the full `/<db>/auth` path) — verified by decoding a live token; the
// source default (iss=baseURL) is misleading. JWKS lives at the full base URL
// + `/.well-known/jwks.json`. Config comes from env baked in at deploy:
//   NEON_AUTH_ORIGIN    -> issuer + audience (e.g. https://ep-x.neonauth.….neon.tech)
//   NEON_AUTH_JWKS_URL  -> full JWKS URL
//   NEON_AUTH_BASE_URL  -> base URL for the /login sign-in proxy (has /<db>/auth)

import { jwtVerify, createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { Buffer } from "node:buffer";

export type Claims = { sub: string; email?: string; name?: string };

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} not set — Neon Auth env missing on this function`);
  return v;
}

export function authOrigin(): string {
  return env("NEON_AUTH_ORIGIN");
}
export function authBaseUrl(): string {
  return env("NEON_AUTH_BASE_URL");
}

// This function's own public host (e.g. br-…-git.compute.….neon.tech), for the
// clone example on the token page. The deployed runtime does NOT expose the
// public host in the request (Host is the internal `fn.local`), so it is baked
// in at deploy via env. Optional — falls back to a placeholder if unset.
export function publicHost(): string {
  return process.env.NEON_GIT_PUBLIC_HOST || "<this-server-host>";
}

// Module-level JWKS singleton: createRemoteJWKSet caches keys and refetches on
// an unknown `kid` (Neon rotates signing keys), so build it once per isolate.
let _jwks: JWTVerifyGetKey | undefined;
function jwks(): JWTVerifyGetKey {
  if (!_jwks) _jwks = createRemoteJWKSet(new URL(env("NEON_AUTH_JWKS_URL")));
  return _jwks;
}

// Verify a raw JWT string. Returns claims on success, null on any failure
// (bad signature, wrong iss/aud, expired, malformed). Always pins algorithms to
// EdDSA — never trust the token header's `alg` (alg-confusion guard).
export async function verifyToken(token: string): Promise<Claims | null> {
  const origin = authOrigin();
  try {
    const { payload } = await jwtVerify(token, jwks(), {
      issuer: origin,
      audience: origin,
      algorithms: ["EdDSA"],
    });
    // Require an expiry: jose only checks `exp` when present, and a token
    // without one would be accepted forever. Neon Auth always sets it (~15m).
    if (typeof payload.exp !== "number") return null;
    if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;
    // Reject anonymous-plugin tokens: they carry sub:"anonymous" and are not a
    // real user identity, so they must never own or access a repo.
    if (payload.sub === "anonymous") return null;
    const email = typeof payload.email === "string" ? payload.email : undefined;
    const name = typeof payload.name === "string" ? payload.name : undefined;
    return { sub: payload.sub, email, name };
  } catch {
    return null;
  }
}

const COOKIE = "ngit_token";

// Extract the bearer token from a request: browser cookie first, then the git
// HTTP Basic password. Returns the raw JWT string or null.
export function tokenFromRequest(c: any): string | null {
  const cookie = c.req.header("cookie");
  if (cookie) {
    for (const part of cookie.split(";")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      if (part.slice(0, eq).trim() === COOKIE) {
        // A malformed percent-encoding must not throw out of the auth path (it
        // would 500 every request); treat an undecodable cookie as no token.
        try {
          return decodeURIComponent(part.slice(eq + 1).trim());
        } catch {
          return null;
        }
      }
    }
  }
  const authz = c.req.header("authorization");
  if (authz && authz.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authz.slice(6), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      // git sends `username:password`; the JWT is the password (any username).
      return colon === -1 ? decoded : decoded.slice(colon + 1);
    } catch {
      return null;
    }
  }
  return null;
}

// Verify the request's token, or null if absent/invalid.
export async function requireAuth(c: any): Promise<Claims | null> {
  const token = tokenFromRequest(c);
  if (!token) return null;
  return verifyToken(token);
}

export const COOKIE_NAME = COOKIE;
