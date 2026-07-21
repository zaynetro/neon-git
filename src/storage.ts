// Neon Storage (S3-compatible) client for big-blob offload (Demo 3).
//
// Git blobs larger than the inline threshold are stored here instead of the
// Postgres `objects.data` bytea; the row keeps only a `storage_key` pointer
// plus `type`/`size` (clone needs those). The bytes written are the *exact*
// `content` payload (isomorphic-git `format:"content"`), byte-identical to what
// Demo 1 stored inline — so an offloaded OID reconstructs the same git object.
//
// Credentials are auto-injected by the Neon Functions runtime (and by
// `neonctl dev` once the bucket exists on the branch) as four env vars:
//   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3, AWS_REGION
// There is no session token and no force-path-style env var (verified by the
// Demo 3 spike) — forcePathStyle is hardcoded true (Neon's wildcard TLS cert
// puts the branch id in the subdomain, so the bucket name must travel in the
// path). The WHEN_REQUIRED checksum flags avoid the AWS-SDK >=3.729 CRC32
// trailer that S3-compatible endpoints reject.

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { Buffer } from "node:buffer";

// The bucket declared in neon.ts (`preview.buckets`). Branch-scoped; the
// injected credentials grant access to every bucket on the branch.
export const BUCKET = "git-objects";

let _client: S3Client | undefined;

// A plain AWS region label (e.g. "us-east-2"). The Neon-injected AWS_REGION is
// sometimes the full cell subdomain ("c-3.us-east-2.aws.neon.tech"), which the
// SDK rejects. Neon Storage ignores the region (path-style + explicit endpoint),
// so: keep a valid label as-is, extract one from a dotted value if present, else
// default to us-east-2.
function normalizeRegion(region: string | undefined): string {
  const DEFAULT = "us-east-2";
  if (!region) return DEFAULT;
  if (/^[a-z]{2}-[a-z]+-\d+$/.test(region)) return region;
  const m = region.match(/[a-z]{2}-[a-z]+-\d+/);
  return m ? m[0] : DEFAULT;
}

function client(): S3Client {
  if (!_client) {
    const endpoint = process.env.AWS_ENDPOINT_URL_S3;
    const region = process.env.AWS_REGION;
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (!endpoint || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "Neon Storage env not set (need AWS_ENDPOINT_URL_S3, " +
          "AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)",
      );
    }
    _client = new S3Client({
      // The injected AWS_REGION is sometimes the cell subdomain
      // (e.g. "c-3.us-east-2.aws.neon.tech"), which the AWS SDK rejects as an
      // invalid hostname component. Neon Storage is S3-compatible and ignores
      // the region anyway (path-style, explicit endpoint), so normalize to a
      // plain region: use AWS_REGION only if it looks valid, else a safe default.
      region: normalizeRegion(region),
      endpoint,
      forcePathStyle: true,
      // Avoid the AWS-SDK CRC32 trailer that breaks S3-compatible endpoints.
      // Do NOT pass per-request ChecksumAlgorithm/ChecksumSHA256 — that would
      // re-enable the trailer and override these defaults.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: { accessKeyId, secretAccessKey },
    });
  }
  return _client;
}

// A git object id: exactly 40 lowercase hex (SHA-1). Used to keep attacker-
// influenced push content out of S3 key construction.
const OID_RE = /^[0-9a-f]{40}$/;
// A repo name safe to embed as the leading S3 key segment: alphanumeric start,
// then alphanumerics / dot / dash / underscore; no slash, no "."/".." traversal,
// non-empty, bounded length. The repo string comes from the request path on a
// public endpoint, so without this the per-repo key prefix would be forgeable
// (cross-repo blob read/overwrite). Mirrors the boundary check in git.ts.
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// Object key for a repo's offloaded git object. OID is content-addressed, so
// the same object across repos still gets distinct keys (per-repo namespace).
// Asserts both components (defense in depth — callers also validate at the HTTP
// boundary) so a malformed repo/oid can never escape its key prefix.
export function objectKey(repo: string, oid: string): string {
  if (!REPO_RE.test(repo)) throw new Error(`invalid repo name for storage key: ${JSON.stringify(repo)}`);
  if (!OID_RE.test(oid)) throw new Error(`invalid oid for storage key: ${JSON.stringify(oid)}`);
  return `${repo}/${oid}`;
}

export async function putBytes(repo: string, oid: string, data: Buffer): Promise<string> {
  const Key = objectKey(repo, oid);
  await client().send(
    new PutObjectCommand({ Bucket: BUCKET, Key, Body: data }),
  );
  return Key;
}

export async function getBytes(repo: string, oid: string): Promise<Buffer> {
  const res = await client().send(
    new GetObjectCommand({ Bucket: BUCKET, Key: objectKey(repo, oid) }),
  );
  if (!res.Body) throw new Error(`empty body for s3 object ${objectKey(repo, oid)}`);
  return Buffer.from(await res.Body.transformToByteArray());
}
