import { defineConfig } from "@neondatabase/config/v1";

// Demo 4 Neon Auth env for the function. The base URL / origin / JWKS URL are
// per-branch (each Neon endpoint has its own Better Auth instance + signing
// keys), so they are NOT hardcoded — the deployer exports them for the target
// branch before `neonctl deploy` (see `neonctl neon-auth status`). ORIGIN is the
// token's iss/aud (scheme+host only — verified against a live token; the full
// base URL is NOT the audience). Empty strings are fine at config-eval time; the
// function throws only if it actually needs a missing var at request time.
const authEnv = {
  NEON_AUTH_BASE_URL: process.env.NEON_AUTH_BASE_URL ?? "",
  NEON_AUTH_ORIGIN: process.env.NEON_AUTH_ORIGIN ?? "",
  NEON_AUTH_JWKS_URL: process.env.NEON_AUTH_JWKS_URL ?? "",
  // This function's own public host, for the clone example on the /login page.
  // The deployed runtime doesn't expose it in the request (Host = internal
  // `fn.local`), so bake it in at deploy. Cosmetic only.
  NEON_GIT_PUBLIC_HOST: process.env.NEON_GIT_PUBLIC_HOST ?? "",
};

export default defineConfig({
  // Demo 4: Neon Auth (Better Auth) gates the whole server. Enabling it here
  // means `neonctl deploy` keeps it on; it can also be toggled with
  // `neonctl neon-auth enable`. All repos are private + owner-only.
  auth: true,
  preview: {
    functions: {
      git: {
        name: "Neon Git server",
        // HTTPS smart-git server (clone + push). DATABASE_URL is auto-injected
        // by the Functions runtime for the branch this is deployed to.
        source: "./functions/git.ts",
        env: authEnv,
      },
    },
    // Demo 3: big-blob offload. Git blobs > 1 MB are stored here (S3-compatible
    // Neon Storage) instead of Postgres bytea; the object row keeps only a
    // pointer (storage_key) plus type/size. `neonctl deploy` provisions the
    // bucket and auto-injects AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY /
    // AWS_ENDPOINT_URL_S3 / AWS_REGION into the function (no session token, and
    // NO force-path-style env var — that is hardcoded in the S3 client).
    // Buckets are branch-scoped and private by default.
    buckets: {
      "git-objects": {},
    },
  },
});
