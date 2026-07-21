// /login — minimal email/password sign-in (Demo 4).
//
// The function proxies credentials to Neon Auth server-side (no SDK, no OAuth,
// no 3rd-party-cookie dance): POST /sign-in/email to get a session cookie, then
// GET /token with that cookie to mint the JWT. We store the JWT in our OWN
// first-party `ngit_token` cookie (HttpOnly, so the browser is authed) and echo
// it once on the page so it can be pasted as the git HTTP Basic password.
//
// The Neon Auth sign-in endpoint requires an `Origin` header (it validates
// against trusted domains); we send our function origin.

import { html, raw } from "hono/html";
import { authBaseUrl, authOrigin, publicHost, COOKIE_NAME } from "./auth.js";

const PAGE_STYLE = `
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  background: #ffffff; color: #1f2328; margin: 0; }
.wrap { max-width: 340px; margin: 80px auto; padding: 0 16px; }
.wrap.wide { max-width: 620px; }
h1 { font-size: 20px; margin: 0 0 4px; }
.sub { color: #59636e; font-size: 13px; margin: 0 0 24px; }
.neon { color: #00e599; }
label { display: block; font-size: 12px; font-weight: 600; margin: 12px 0 4px; }
input { width: 100%; padding: 8px 10px; border: 1px solid #d1d9e0; border-radius: 6px; font-size: 14px; }
button { width: 100%; margin-top: 16px; padding: 9px; border: 0; border-radius: 6px;
  background: #1f883d; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
.err { margin-top: 16px; padding: 8px 12px; border-radius: 6px; background: #ffebe9;
  border: 1px solid #ff818266; color: #cf222e; font-size: 13px; }
.tok { margin-top: 20px; }
.tok textarea { width: 100%; height: 90px; font-family: ui-monospace, Menlo, monospace;
  font-size: 11px; padding: 8px; border: 1px solid #d1d9e0; border-radius: 6px; word-break: break-all; }
.hint { color: #59636e; font-size: 12px; margin-top: 8px; }
code { background: #f6f8fa; padding: 1px 5px; border-radius: 4px; font-size: 12px;
  font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
.clone { margin-top: 28px; border-top: 1px solid #d1d9e0; padding-top: 16px; }
.clone h2 { font-size: 15px; margin: 0 0 12px; }
.clone ol { margin: 0; padding-left: 20px; }
.clone li { margin-bottom: 10px; font-size: 13px; line-height: 1.5; }
.clone pre { background: #f6f8fa; border: 1px solid #d1d9e0; border-radius: 6px;
  padding: 8px 10px; font-size: 12px; overflow-x: auto; margin: 6px 0 0;
  font-family: ui-monospace, Menlo, monospace; }
`;

// A login page's CSP must permit the form to submit to itself; the strict
// `default-src 'none'` used for repo pages would still allow same-origin form
// POST (form-action defaults to it) but we set it explicitly for clarity.
const LOGIN_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  "Referrer-Policy": "no-referrer",
};

function loginShell(inner: unknown, opts: { wide?: boolean; sub?: string } = {}) {
  const wrapClass = opts.wide ? "wrap wide" : "wrap";
  const sub = opts.sub ?? "Sign in to access your repositories.";
  const body = html`<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Sign in · neon-git</title><style>${raw(PAGE_STYLE)}</style></head>
<body><div class="${wrapClass}">
  <h1><span class="neon">◆</span> neon-git</h1>
  ${sub ? html`<p class="sub">${sub}</p>` : ""}
  ${inner}
</div></body></html>`;
  return body;
}

export function loginResponse(
  c: any,
  inner: unknown,
  status = 200,
  opts: { wide?: boolean; sub?: string } = {},
): Response {
  return c.html(loginShell(inner, opts) as any, status, LOGIN_HEADERS);
}

export function renderLoginForm(error?: string) {
  return html`
    <form method="post" action="/login">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <button type="submit">Sign in</button>
    </form>
    ${error ? html`<div class="err">${error}</div>` : ""}`;
}

// Render the post-login page: the browser is already authed via the cookie; we
// also show the JWT so it can be copied as the git password, plus step-by-step
// clone instructions. The example URL uses the server's baked-in public host.
export function renderLoggedIn(token: string) {
  const host = publicHost();
  return html`
    <p>Signed in. The browser is authenticated (cookie set) — <a href="/">browse your repositories</a>.</p>
    <div class="tok">
      <label>Access token (this is your git password)</label>
      <textarea readonly onclick="this.select()">${token}</textarea>
      <p class="hint">Expires in ~15 min. To refresh it, just sign in again — no need to sign out.</p>
    </div>
    <div class="clone">
      <h2>Clone a repository</h2>
      <ol>
        <li>Copy a repo's URL from the browser address bar, e.g.
          <code>https://${host}/demo2</code>, and run:
          <pre>git clone https://${host}/demo2</pre>
        </li>
        <li>git will prompt for a <strong>Username</strong> — type <code>demo</code>
          (any value works; the username is ignored).</li>
        <li>git will prompt for a <strong>Password</strong> — paste the
          <strong>access token</strong> above.</li>
      </ol>
      <p class="hint">Prefer one line? Put both in the URL (token is the password,
        username ignored): <code>git clone https://demo:&lt;token&gt;@${host}/demo2</code></p>
    </div>`;
}

export type SignInResult =
  | { ok: true; token: string }
  | { ok: false; error: string };

// Proxy email/password to Neon Auth and mint a JWT. Two hops:
//   1. POST <base>/sign-in/email -> Set-Cookie session_token
//   2. GET  <base>/token  with that cookie -> { token: <JWT> }
export async function signIn(email: string, password: string): Promise<SignInResult> {
  const base = authBaseUrl();
  // Neon Auth validates the request origin against its trusted domains. Two
  // runtime facts shape how we present it:
  //  - server-side (undici) fetch CANNOT set `Origin` (forbidden header, silently
  //    stripped) → the request would 403 MISSING_OR_NULL_ORIGIN. `Referer` is not
  //    forbidden and Neon Auth derives the origin from it, so we send that.
  //  - the origin MUST be trusted. We do NOT use this function's own request URL:
  //    inside the deployed Function `c.req.url` is an internal host (`fn.local`),
  //    which is not trusted → 403 INVALID_ORIGIN. Instead use the Neon Auth
  //    ORIGIN itself, which is always a valid origin for its own endpoint and
  //    needs no `neonctl neon-auth domain add`.
  const referer = `${authOrigin()}/`;
  let signInRes: Response;
  try {
    signInRes = await fetch(`${base}/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Referer: referer },
      body: JSON.stringify({ email, password }),
    });
  } catch (e) {
    return { ok: false, error: "Could not reach the auth service." };
  }
  if (!signInRes.ok) {
    return { ok: false, error: "Invalid email or password." };
  }
  // Better Auth may set MULTIPLE cookies (session token + session data). Use
  // getSetCookie() to get them as an array (headers.get folds them into one
  // comma-joined string that a naive split would corrupt), and forward every
  // `name=value` pair as the Cookie request header to /token.
  const setCookies = signInRes.headers.getSetCookie();
  if (!setCookies || setCookies.length === 0) {
    return { ok: false, error: "Sign-in did not return a session." };
  }
  const cookiePair = setCookies.map((sc) => sc.split(";")[0]).join("; ");

  let tokenRes: Response;
  try {
    tokenRes = await fetch(`${base}/token`, {
      headers: { Cookie: cookiePair, Referer: referer },
    });
  } catch {
    return { ok: false, error: "Could not fetch the access token." };
  }
  if (!tokenRes.ok) return { ok: false, error: "Could not fetch the access token." };
  const body = (await tokenRes.json().catch(() => null)) as { token?: string } | null;
  if (!body?.token) return { ok: false, error: "Auth service returned no token." };
  return { ok: true, token: body.token };
}

// Set-Cookie value for our first-party token cookie. 15 min matches the JWT TTL.
export function tokenCookie(token: string): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`;
}

// Set-Cookie value that clears the token cookie (Max-Age=0). Used by /logout.
export function clearTokenCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// Render the signed-out confirmation.
export function renderLoggedOut() {
  return html`
    <p>Signed out.</p>
    <p><a href="/login">Sign in again</a></p>`;
}
