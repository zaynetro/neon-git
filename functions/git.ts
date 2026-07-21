// Neon git server — smart-HTTP transport as a single Neon Function.
//
// Exports a Hono app as the default export; the runtime calls app.fetch(req).
// DATABASE_URL is injected into process.env by the runtime.

import { Hono } from "hono";
import zlib from "node:zlib";
import { Buffer } from "node:buffer";
import { advertiseUploadPack, uploadPack } from "../src/uploadpack.js";
import { advertiseReceivePack, receivePack } from "../src/receivepack.js";
import * as store from "../src/store.js";
import { loadPath, defaultBranch } from "../src/nav.js";
import {
  renderRepoIndex,
  renderTree,
  renderBlob,
  renderNotFound,
  imageMime,
} from "../src/render.js";
import { requireAuth, type Claims } from "../src/auth.js";
import {
  loginResponse,
  renderLoginForm,
  renderLoggedIn,
  renderLoggedOut,
  signIn,
  tokenCookie,
  clearTokenCookie,
} from "../src/login.js";

const app = new Hono();

function stripGit(repo: string): string {
  return repo.endsWith(".git") ? repo.slice(0, -4) : repo;
}

// The repo name reaches both the Postgres repo_id and the S3 object-key prefix
// (Demo 3). On this public, unauthenticated endpoint a crafted name (embedded
// slash via %2F, "..", empty) could otherwise forge another repo's key prefix,
// so reject anything outside the allowlist before any store/storage call.
// Sentinel return: callers branch on the Response.
function repoOr(c: any, kind: "git" | "ui"): string | Response {
  const repo = stripGit(c.req.param("repo"));
  if (!store.isValidRepoName(repo)) {
    return kind === "git"
      ? c.text("invalid repository name", 400)
      : htmlResponse(c, renderNotFound("repository not found"), 404);
  }
  return repo;
}

async function readBody(c: any): Promise<Buffer> {
  const ab = await c.req.arrayBuffer();
  let buf = Buffer.from(ab);
  const enc = c.req.header("content-encoding");
  if (enc && enc.toLowerCase().includes("gzip")) {
    buf = zlib.gunzipSync(buf);
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Authentication + authorization (Demo 4). All repos are private and
// owner-only; there is no anonymous path. Two transports share one verifier:
// git uses HTTP Basic (JWT as password), the browser uses the ngit_token
// cookie. See src/auth.ts.
// ---------------------------------------------------------------------------

// Header display name for a signed-in user: prefer the Better Auth display
// `name`, fall back to `email`, then the opaque user id. (Better Auth users have
// an email + an optional display name — there is no separate "username".)
function displayName(claims: Claims): string {
  return claims.name || claims.email || claims.sub;
}

// A 401 that makes stock git prompt for credentials. git sends no creds
// preemptively — it retries with Basic only after a 401 + this header on the
// info/refs GET, then sends them on the follow-up POST too.
function gitUnauthorized(c: any): Response {
  return new Response("authentication required\n", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="neon-git"',
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

// Non-owner access to a private repo returns 404, not 403 — don't leak that the
// repo exists. Same body a genuinely-missing repo would produce.
function gitNotFound(c: any): Response {
  return c.text("repository not found\n", 404);
}

// Authorize a git request against a repo. `write` = a push (receive-pack).
// Returns the caller's claims on success, or a Response to send back.
// Unclaimed repos allow any authenticated user to push (claim-on-first-push);
// the actual claim happens atomically inside receivePack. Reads and pushes to a
// claimed repo require ownership.
async function authorizeGit(
  c: any,
  repo: string,
  write: boolean,
): Promise<Claims | Response> {
  const claims = await requireAuth(c);
  if (!claims) return gitUnauthorized(c);
  const owner = await store.getRepoOwner(repo);
  if (owner === null) {
    // Ownerless. Two cases:
    //  - genuinely EMPTY (no objects): a new repo → allow the push advert/POST
    //    (claim-on-first-push). A read is a 404.
    //  - has objects but no owner row (a legacy/un-backfilled repo): must NOT be
    //    claimable — otherwise any authed user could push a no-op to seize it and
    //    clone its contents, and the receive-pack advert would leak its refs. So
    //    treat it as 404 for everyone until an owner row exists (backfill assigns
    //    one). This makes backfill a convenience, not a load-bearing control.
    if (!write) return gitNotFound(c);
    if (await store.repoHasObjects(repo)) return gitNotFound(c);
    return claims;
  }
  if (owner !== claims.sub) return gitNotFound(c);
  return claims;
}

// Authorize a UI (browser) request: require auth + ownership, else render the
// login form in place (no redirect — the Functions edge turns 3xx into a bare
// 404). Non-owner of an existing repo -> 404 (don't leak existence).
async function authorizeUi(c: any, repo: string): Promise<Claims | Response> {
  const claims = await requireAuth(c);
  if (!claims) return loginResponse(c, renderLoginForm(), 401);
  const owner = await store.getRepoOwner(repo);
  if (owner === null || owner !== claims.sub) {
    return htmlResponse(c, renderNotFound("repository not found"), 404);
  }
  return claims;
}

// GET /:repo/info/refs?service=git-upload-pack|git-receive-pack
app.get("/:repo/info/refs", async (c) => {
  const repo = repoOr(c, "git");
  if (typeof repo !== "string") return repo;
  const service = c.req.query("service");

  if (service === "git-upload-pack") {
    // The advertisement authz is service-aware: a fetch advert needs read
    // (owner) access. The 401 must originate here — git only sends creds after
    // seeing it on this GET.
    const authed = await authorizeGit(c, repo, false);
    if (authed instanceof Response) return authed;
    const body = await advertiseUploadPack(repo);
    return new Response(body, {
      headers: {
        "Content-Type": "application/x-git-upload-pack-advertisement",
        "Cache-Control": "no-cache",
      },
    });
  }
  if (service === "git-receive-pack") {
    // A push advert needs write access; an unclaimed repo lets any authed user
    // through (claim-on-first-push).
    const authed = await authorizeGit(c, repo, true);
    if (authed instanceof Response) return authed;
    const body = await advertiseReceivePack(repo);
    return new Response(body, {
      headers: {
        "Content-Type": "application/x-git-receive-pack-advertisement",
        "Cache-Control": "no-cache",
      },
    });
  }
  return c.text("dumb http not supported", 400);
});

// POST /:repo/git-upload-pack  (clone/fetch)
app.post("/:repo/git-upload-pack", async (c) => {
  const repo = repoOr(c, "git");
  if (typeof repo !== "string") return repo;
  // git sends creds preemptively on this POST (after the GET 401); guard it too.
  const authed = await authorizeGit(c, repo, false);
  if (authed instanceof Response) return authed;
  const body = await readBody(c);
  const out = await uploadPack(repo, body);
  return new Response(out, {
    headers: {
      "Content-Type": "application/x-git-upload-pack-result",
      "Cache-Control": "no-cache",
    },
  });
});

// POST /:repo/git-receive-pack  (push)
app.post("/:repo/git-receive-pack", async (c) => {
  const repo = repoOr(c, "git");
  if (typeof repo !== "string") return repo;
  const authed = await authorizeGit(c, repo, true);
  if (authed instanceof Response) return authed;
  const body = await readBody(c);
  // Claim the repo for the pusher atomically. If it was already claimed by
  // someone else (a race between the advert check and now), the claim returns
  // the real owner and we reject rather than writing into their repo.
  const owner = await store.claimRepo(repo, authed.sub);
  if (owner !== authed.sub) return gitNotFound(c);
  const out = await receivePack(repo, body);
  return new Response(out, {
    headers: {
      "Content-Type": "application/x-git-receive-pack-result",
      "Cache-Control": "no-cache",
    },
  });
});

// ---------------------------------------------------------------------------
// Read-only repo browser (Demo 2).
//
// Registered AFTER the git smart-HTTP routes above so the reserved segments
// (info/refs, git-upload-pack, git-receive-pack) always win. `/:repo` and
// `/:repo/` are exact single-segment matches, so they can never shadow the
// 3-segment `/:repo/info/refs`. Hono has no named-wildcard capture, so the
// rest-of-path is parsed by hand from the URL with a `..` / empty-segment guard.
// ---------------------------------------------------------------------------

// HTML responses carry a tight CSP and nosniff: repo content is untrusted and
// the function origin is public + unauthenticated, so a stored XSS would run
// here. The only inline styling comes from our own <style> block.
// `img-src 'self'` lets the blob page embed same-origin images (the /raw route
// serves allowlisted raster types with their real Content-Type). No other
// resource type is permitted, so this stays XSS-safe on the public endpoint.
const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'",
  "Referrer-Policy": "no-referrer",
};

// Use c.html so Hono resolves hono/html's deferred async callbacks (nested
// arrays/templates). Building a Response from String(...) directly would stop at
// the first deferred segment and silently truncate the page.
function htmlResponse(c: any, body: unknown, status = 200): Response {
  return c.html(body as any, status, HTML_HEADERS);
}

// Parse the rest-of-path after a known number of leading segments
// (repo / kind / ref = 3). Returns decoded, validated segments or null if any
// segment is empty, ".", "..", or contains a slash / NUL after decoding.
function restParts(url: string, lead: number): string[] | null {
  const pathname = new URL(url).pathname;
  const segs = pathname.split("/").filter((s) => s.length > 0).slice(lead);
  const parts: string[] = [];
  for (const s of segs) {
    let d: string;
    try {
      d = decodeURIComponent(s);
    } catch {
      return null;
    }
    if (d === "" || d === "." || d === ".." || d.includes("/") || d.includes("\0")) {
      return null;
    }
    parts.push(d);
  }
  return parts;
}

// Whether the path's final segment is an allowlisted image — if so the blob
// page renders an <img> and never needs the bytes server-side, so loadPath can
// skip the (possibly S3) byte fetch.
function isImagePath(parts: string[]): boolean {
  return parts.length > 0 && imageMime(parts[parts.length - 1]) !== null;
}

function safeFilename(name: string): string {
  const base = name.split("/").pop() ?? "file";
  return base.replace(/[^\w.\-]+/g, "_").slice(0, 100) || "file";
}

// Never surface a raw DB/parse error (with a stack) on this public endpoint;
// return a CSP-carrying 500 page instead.
app.onError((err, c) => {
  // Log server-side for ops; never surface the stack on this public endpoint.
  console.error("request error:", err instanceof Error ? err.stack : err);
  return htmlResponse(c, renderNotFound("internal error"), 500);
});

// Browsers request this on every page; answer cheaply without a DB round-trip
// (no favicon loads anyway under `default-src 'none'`).
app.get("/favicon.ico", (c) => c.body(null, 204));

// --- Login (Demo 4). Exempt from auth; email/password proxied to Neon Auth. ---
app.get("/login", (c) => loginResponse(c, renderLoginForm()));

app.post("/login", async (c) => {
  const form = await c.req.parseBody();
  const email = typeof form.email === "string" ? form.email : "";
  const password = typeof form.password === "string" ? form.password : "";
  if (!email || !password) {
    return loginResponse(c, renderLoginForm("Email and password are required."), 400);
  }
  const result = await signIn(email, password);
  if (!result.ok) {
    return loginResponse(c, renderLoginForm(result.error), 401);
  }
  // Set our first-party token cookie (browser auth) AND show the JWT so it can
  // be pasted as the git password. No redirect (the edge turns 3xx into 404).
  // Set the cookie on the context first so it lands in the c.html() response.
  // The public host (for the clone example) comes from the request URL — this
  // runs behind the edge on a browser request, so c.req.url is the public URL.
  c.header("Set-Cookie", tokenCookie(result.token));
  return loginResponse(c, renderLoggedIn(result.token), 200, {
    wide: true,
    sub: "",
  });
});

// Sign out: clear the token cookie and confirm. (GET so a plain header link
// works; no CSRF concern — logging out is not a state-changing action on data.)
app.get("/logout", (c) => {
  c.header("Set-Cookie", clearTokenCookie());
  return loginResponse(c, renderLoggedOut(), 200, { sub: "" });
});

// Root: list the authenticated user's own repositories (all repos are private).
app.get("/", async (c) => {
  await store.bootstrap();
  const claims = await requireAuth(c);
  if (!claims) return loginResponse(c, renderLoginForm(), 401);
  const repos = await store.listReposForOwner(claims.sub);
  return htmlResponse(c, renderRepoIndex(repos, displayName(claims)));
});

// /:repo (and /:repo/) -> render the default branch's root tree directly.
// NOTE: we render in place rather than 302-redirecting to /:repo/tree/<branch>/.
// The Neon Functions edge turns a function 3xx response into a bare 404, so a
// redirect here would break every link on the repo index. Direct render avoids
// that and keeps the index -> repo navigation working.
async function repoRoot(c: any): Promise<Response> {
  await store.bootstrap();
  const repo = repoOr(c, "ui");
  if (typeof repo !== "string") return repo;
  const authed = await authorizeUi(c, repo);
  if (authed instanceof Response) return authed;
  const branch = await defaultBranch(repo);
  if (!branch) {
    return htmlResponse(c, renderNotFound(`repository "${repo}" not found`), 404);
  }
  const res = await loadPath(repo, branch, []);
  if (res.kind !== "tree") {
    return htmlResponse(c, renderNotFound(`repository "${repo}" is empty`), 404);
  }
  return htmlResponse(c, renderTree(repo, branch, [], res.entries, displayName(authed)));
}
app.get("/:repo", repoRoot);
app.get("/:repo/", repoRoot);

// Tree / blob browsing. `:ref` is a single segment (branch short-name, tag, or
// 40-hex oid); slash-branches are a documented limitation.
async function serveTree(c: any): Promise<Response> {
  await store.bootstrap();
  const repo = repoOr(c, "ui");
  if (typeof repo !== "string") return repo;
  const authed = await authorizeUi(c, repo);
  if (authed instanceof Response) return authed;
  const ref = c.req.param("ref");
  const parts = restParts(c.req.url, 3);
  if (parts === null) return htmlResponse(c, renderNotFound("invalid path"), 404);

  const res = await loadPath(repo, ref, parts, { skipBlobData: isImagePath(parts) });
  if (res.kind === "not-found") {
    return htmlResponse(c, renderNotFound(`path not found (${res.reason})`), 404);
  }
  if (res.kind === "blob") {
    // A file reached via /tree/ -> render it as a blob in place (no redirect;
    // the Functions edge would turn a 3xx into a 404).
    return htmlResponse(c, renderBlob(repo, ref, parts, res.data, res.size, displayName(authed)));
  }
  return htmlResponse(c, renderTree(repo, ref, parts, res.entries, displayName(authed)));
}
app.get("/:repo/tree/:ref", serveTree);
app.get("/:repo/tree/:ref/*", serveTree);

async function serveBlob(c: any): Promise<Response> {
  await store.bootstrap();
  const repo = repoOr(c, "ui");
  if (typeof repo !== "string") return repo;
  const authed = await authorizeUi(c, repo);
  if (authed instanceof Response) return authed;
  const ref = c.req.param("ref");
  const parts = restParts(c.req.url, 3);
  if (parts === null || parts.length === 0) {
    return htmlResponse(c, renderNotFound("invalid path"), 404);
  }

  const res = await loadPath(repo, ref, parts, { skipBlobData: isImagePath(parts) });
  if (res.kind === "not-found") {
    return htmlResponse(c, renderNotFound(`path not found (${res.reason})`), 404);
  }
  if (res.kind === "tree") {
    // A directory reached via /blob/ -> render it as a tree in place (no
    // redirect; the Functions edge would turn a 3xx into a 404).
    return htmlResponse(c, renderTree(repo, ref, parts, res.entries, displayName(authed)));
  }
  return htmlResponse(c, renderBlob(repo, ref, parts, res.data, res.size, displayName(authed)));
}
app.get("/:repo/blob/:ref", serveBlob);
app.get("/:repo/blob/:ref/*", serveBlob);

// Raw bytes. Never served as text/html; nosniff + sandbox CSP + a download
// disposition neutralise any sniff-based stored XSS in repo content.
async function serveRaw(c: any): Promise<Response> {
  await store.bootstrap();
  const repo = repoOr(c, "ui");
  if (typeof repo !== "string") return repo;
  const authed = await authorizeUi(c, repo);
  if (authed instanceof Response) return authed;
  const ref = c.req.param("ref");
  const parts = restParts(c.req.url, 3);
  if (parts === null || parts.length === 0) {
    return htmlResponse(c, renderNotFound("invalid path"), 404);
  }
  const res = await loadPath(repo, ref, parts);
  if (res.kind !== "blob" || res.data === null) {
    return htmlResponse(c, renderNotFound("file not found"), 404);
  }
  // Serve allowlisted raster images with their real Content-Type so the blob
  // page's <img> renders them; everything else stays text/plain (never
  // text/html from repo bytes). nosniff makes the browser honor the declared
  // type strictly — a polyglot image can't be reinterpreted as HTML, and an
  // SVG (not in the allowlist) is served as text/plain, not as an active doc.
  const mime = imageMime(res.name);
  return new Response(res.data, {
    headers: {
      "Content-Type": mime ?? "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": `inline; filename="${safeFilename(res.name)}"`,
      "Referrer-Policy": "no-referrer",
    },
  });
}
app.get("/:repo/raw/:ref", serveRaw);
app.get("/:repo/raw/:ref/*", serveRaw);

export default app;
