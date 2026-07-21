# neon-git

A git hosting server that runs as a **single serverless function** and stores
everything in Postgres. `git clone` and `git push` work against it over plain
HTTPS, the repository browser is served by the same function, large files are
transparently offloaded to S3-compatible object storage, and every repository is
private behind token auth.

It is built on [Neon](https://neon.com): git objects live in Neon Postgres, big
blobs in [Neon Storage](https://neon.com/docs/storage/overview), authentication
runs on [Neon Auth](https://neon.com/docs/auth/overview), and the whole thing
deploys as one
[Neon Functions](https://neon.com/docs/compute/functions/overview) app. There is no
always-on VM, no `git` binary on a server, and no external build
infrastructure — the git server *is* the function.

## Why this exists

The premise: **developers push code to git, and it instantly runs as serverless
functions** — a whole forge (git storage, browser, auth, and later CI/PRs) built
directly on a serverless Postgres platform. The load-bearing question was whether
a git server can itself be a stateless function with no raw TCP listener. The
answer is yes, because git's *smart-HTTP* transport is just request/response:

```
GET  /:repo/info/refs?service=git-upload-pack    ref advertisement (clone/fetch)
POST /:repo/git-upload-pack                       send packfile     (clone/fetch)
GET  /:repo/info/refs?service=git-receive-pack    ref advertisement (push)
POST /:repo/git-receive-pack                       receive packfile  (push)
```

Those four routes map cleanly onto a [Hono](https://hono.dev) app. The hard part
is the *pack protocol* behind them (ref negotiation, packfile read/write, delta
resolution) — which is handled here in pure JavaScript by reusing
[isomorphic-git](https://isomorphic-git.org) internals, so no native modules or
subprocess are needed in the serverless runtime. (SSH was ruled out: it would
need a separate always-on TCP listener, defeating the serverless model.)

## How it works

The function is stateless. On each git request it rehydrates a minimal in-memory
`.git` (via [`memfs`](https://github.com/streamich/memfs)) from Postgres, runs
isomorphic-git's pack machinery, and persists the result back. Postgres is the
source of truth; objects are stored as individual rows keyed by their git oid.

- **Push** parses the ref-update commands, `indexPack`s the received pack (which
  resolves deltas), reads each object out, and writes it as a row — then applies
  the ref update as a transactional compare-and-swap.
- **Clone** selects the repo's objects, packs them in-memory with `packObjects`,
  and streams the packfile back.
- **Browse** reads git objects directly from Postgres (no pack machinery) and
  renders server-side HTML — a file tree, blob view with line numbers, and a raw
  endpoint, with a strict CSP because repository content is untrusted.
- **Large blobs** (> 1 MiB) are written to object storage instead of a Postgres
  `bytea`; the row keeps only a pointer plus the object's type/size, so clones
  remain byte-identical and `git fsck`-clean (this is not git-LFS — the git oid
  and protocol are unchanged).
- **Auth** uses [Neon Auth](https://neon.com/docs/auth/overview) as the identity
  provider. One verifier gates both transports: git sends a Neon Auth token as
  the HTTP Basic password, the browser carries it in a first-party cookie. Every
  repository is private and owned by its first authenticated pusher; non-owners
  get a 404 (existence is never leaked).

## How it was built

The project grew in four milestones, each verified end-to-end against a live
deployment before the next:

1. **Git server** — `clone` + `push` with objects stored in Postgres. Proved the
   smart-HTTP-as-a-function thesis and the pure-JS pack engine.
2. **Repository browser** — the same function also serves a read-only web UI
   (file tree, blob view, raw download), reading objects straight from Postgres.
3. **Big-blob offload** — files over 1 MiB transparently move to S3-compatible
   object storage while the repo still clones as a normal git repo.
4. **Auth** — [Neon Auth](https://neon.com/docs/auth/overview) (EdDSA JWTs) gates
   both git and the browser; all repos private and owner-only, claimed on first
   push.

## Layout

```
functions/
  git.ts            the Hono app: git smart-HTTP routes, browser routes, /login
src/
  store.ts          Postgres object/ref store + repo ownership; ref compare-and-swap
  storage.ts        S3-compatible client for offloaded blobs
  receivepack.ts    push: parse commands, indexPack, persist objects, update refs
  uploadpack.ts     clone: pack all stored objects, stream the packfile
  pktline.ts        pkt-line framing (encode / parse)
  gitdir.ts         minimal in-memory .git scaffold for isomorphic-git
  gitobj.ts         raw git object parsers (tree/commit) for the browser
  nav.ts            path resolution: ref -> commit -> tree -> {entries | blob}
  render.ts         server-side HTML (tree / blob / index / 404)
  auth.ts           Neon Auth JWT verification (JWKS, algorithm-pinned, fail-closed)
  login.ts          /login: proxy email+password to Neon Auth, mint a token
scripts/
  migrate.mjs         one-shot schema evolution (run at deploy)
  backfill-owners.mjs assign ownership to pre-existing repositories
neon.ts             function + storage-bucket + auth configuration
```

## Running it

Requires Node ≥ 24 and a Neon project.

```bash
npm install
npx tsc --noEmit          # type-check

neonctl dev               # run locally; DATABASE_URL is injected from the .neon context
neonctl deploy            # deploy the function
```

The function reads its configuration from environment variables the runtime
injects — `DATABASE_URL` for Postgres, `AWS_*` for object storage (auto-injected
when a bucket is declared in `neon.ts`), and `NEON_AUTH_*` for token
verification. Nothing is hardcoded; see the comments in `src/auth.ts` and
`src/storage.ts` for the exact contract.

## Status

A working proof-of-concept, not production software. Known limitations: clone
rehydrates all of a repo's objects in memory (bounded by the function's memory
limit); pushes and clones move a whole packfile in one request; there are no
per-repo quotas; and offloaded storage objects are not garbage-collected. The
north-star roadmap (CI/CD on push, pull requests, in-git issues) is not built.
