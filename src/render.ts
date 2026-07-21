// Server-side HTML rendering for the read-only repo browser (Demo 2).
//
// Zero client JS, no build step. Uses hono/html, whose `${}` interpolation
// auto-escapes HTML entities (XSS-safe for untrusted repo content). URL path
// segments are additionally encodeURIComponent'd (escaping != URL-encoding —
// both are needed). The only inline styles come from a trusted <style> block,
// which is why the CSP allows `style-src 'unsafe-inline'`.

import { html, raw } from "hono/html";
import { Buffer } from "node:buffer";
import type { HtmlEscapedString } from "hono/utils/html";
import type { TreeEntry } from "./gitobj.js";

export const MAX_INLINE = 1024 * 1024; // 1 MB inline-render cap
const BINARY_SNIFF = 8192; // bytes scanned for a NUL to detect binary

// Raster image types we will serve with their real Content-Type and render
// inline via <img>. Allowlist only — deliberately EXCLUDES svg (XML that can
// carry <script>): an SVG would be served as text/plain (download) instead.
// Combined with `X-Content-Type-Options: nosniff` on the raw response, serving
// these is XSS-safe — the browser treats the bytes strictly as an image and
// never as HTML, even for a polyglot file.
const IMAGE_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

// MIME type for a filename if it is an allowlisted raster image, else null.
export function imageMime(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return IMAGE_MIME[name.slice(dot + 1).toLowerCase()] ?? null;
}

const STYLE = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  color: #1f2328; background: #ffffff; font-size: 14px; line-height: 1.5;
}
a { color: #0969da; text-decoration: none; }
a:hover { text-decoration: underline; }
.wrap { max-width: 1000px; margin: 0 auto; padding: 24px 16px 64px; }
header.top { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; }
header.top .logo { font-weight: 700; font-size: 18px; color: #1f2328; text-decoration: none; }
header.top .logo:hover { color: #1f2328; text-decoration: none; }
header.top .logo:hover .neon { filter: brightness(0.9); }
header.top .logo .neon { color: #00e599; }
header.top .userbox { margin-left: auto; display: inline-flex; align-items: center; gap: 10px; }
header.top .uname { font-size: 13px; color: #59636e; }
header.top .signout { font-size: 12px; padding: 3px 10px; border: 1px solid #d1d9e0;
  border-radius: 6px; background: #f6f8fa; color: #1f2328; font-weight: 500; }
header.top .signout:hover { background: #eef1f4; text-decoration: none; }
.branch {
  display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px;
  border: 1px solid #d1d9e0; border-radius: 999px; background: #f6f8fa;
  font-size: 12px; color: #59636e;
}
.breadcrumb { font-size: 16px; margin: 8px 0 16px; word-break: break-all; }
.breadcrumb a { font-weight: 600; }
.breadcrumb .sep { color: #59636e; margin: 0 2px; font-weight: 400; }
.breadcrumb .cur { font-weight: 400; color: #59636e; }
.panel { border: 1px solid #d1d9e0; border-radius: 8px; overflow: hidden; }
table.listing { width: 100%; border-collapse: collapse; }
table.listing td { padding: 8px 16px; border-top: 1px solid #d1d9e0; white-space: nowrap; }
table.listing tr:first-child td { border-top: none; }
table.listing tr:hover { background: #f6f8fa; }
table.listing .icon { width: 16px; padding-right: 0; }
table.listing .icon svg { display: block; }
table.listing td a { vertical-align: middle; }
.muted { color: #59636e; }
.blobbar {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 16px; background: #f6f8fa; border-bottom: 1px solid #d1d9e0;
  font-size: 12px; color: #59636e;
}
.blobbar .btn {
  padding: 3px 12px; border: 1px solid #d1d9e0; border-radius: 6px;
  background: #fff; font-weight: 500;
}
table.code { width: 100%; border-collapse: collapse; font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; }
table.code td { padding: 0 10px; vertical-align: top; }
table.code td.ln {
  text-align: right; color: #8c959f; width: 1%; white-space: nowrap;
  user-select: none; border-right: 1px solid #d1d9e0; background: #f6f8fa;
}
table.code td.lc { white-space: pre; width: 100%; }
.notice { padding: 24px 16px; text-align: center; color: #59636e; }
.imgview { padding: 16px; text-align: center; background: #f6f8fa; }
.imgview img { max-width: 100%; height: auto; background: #fff;
  box-shadow: 0 0 0 1px #d1d9e0; border-radius: 4px; }
.empty { padding: 16px; color: #59636e; font-style: italic; }
footer { margin-top: 24px; font-size: 12px; color: #8c959f; }
`;

// Inline SVG octicons (trusted, static markup). Inline SVG needs no extra CSP
// directive — it is part of the document, not a loaded resource — so this works
// under `default-src 'none'` and renders identically regardless of OS fonts
// (unlike emoji, which fall back to tofu where no emoji font is installed).
type IconKind = "dir" | "file" | "submodule" | "repo" | "up";
function icon(kind: IconKind) {
  const paths: Record<IconKind, { fill: string; d: string }> = {
    dir: {
      fill: "#54aeff",
      d: "M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z",
    },
    up: {
      fill: "#54aeff",
      d: "M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z",
    },
    file: {
      fill: "#59636e",
      d: "M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z",
    },
    submodule: {
      fill: "#59636e",
      d: "M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16H8v-1.5h5.25a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5H3.75a.25.25 0 0 0-.25.25V8H2ZM10.5 1.75v2.5c0 .138.112.25.25.25h2.5a.25.25 0 0 0-.06-.1l-2.59-2.59a.25.25 0 0 0-.1-.06ZM0 12.75a.75.75 0 0 1 .75-.75h6.5a.75.75 0 0 1 0 1.5H.75a.75.75 0 0 1-.75-.75Z",
    },
    repo: {
      fill: "#59636e",
      d: "M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.249.249 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z",
    },
  };
  const { fill, d } = paths[kind];
  return raw(
    `<svg viewBox="0 0 16 16" width="16" height="16" fill="${fill}" aria-hidden="true"><path d="${d}"></path></svg>`,
  );
}

function shell(title: string, body: HtmlEscapedString | Promise<HtmlEscapedString>) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${raw(STYLE)}</style>
</head>
<body><div class="wrap">${body}</div></body>
</html>`;
}

// `user` is the signed-in display name/email (Demo 4). When present, the header
// shows it next to a Sign out button. hono/html escapes it (untrusted-ish).
function topbar(user?: string) {
  const right = user
    ? html`<div class="userbox"><span class="uname">${user}</span><a class="signout" href="/logout">Sign out</a></div>`
    : "";
  return html`<header class="top"><a class="logo" href="/" title="All repositories"><span class="neon">◆</span> neon-git</a>${right}</header>`;
}

// Build a URL path from segments, URL-encoding each. Leading slash, no trailing.
function urlPath(...segs: string[]): string {
  return "/" + segs.map((s) => encodeURIComponent(s)).join("/");
}

function treeHref(repo: string, ref: string, parts: string[]): string {
  return urlPath(repo, "tree", ref, ...parts) + (parts.length === 0 ? "/" : "");
}
function blobHref(repo: string, ref: string, parts: string[]): string {
  return urlPath(repo, "blob", ref, ...parts);
}
function rawHref(repo: string, ref: string, parts: string[]): string {
  return urlPath(repo, "raw", ref, ...parts);
}

function breadcrumb(repo: string, ref: string, parts: string[], lastIsFile: boolean) {
  const crumbs: (HtmlEscapedString | Promise<HtmlEscapedString>)[] = [
    html`<a href="${treeHref(repo, ref, [])}">${repo}</a>`,
  ];
  const acc: string[] = [];
  parts.forEach((p, idx) => {
    acc.push(p);
    const isLast = idx === parts.length - 1;
    if (isLast && lastIsFile) {
      crumbs.push(html`<span class="cur">${p}</span>`);
    } else {
      crumbs.push(html`<a href="${treeHref(repo, ref, acc.slice())}">${p}</a>`);
    }
  });
  const sep = raw(`<span class="sep">/</span>`);
  const joined = crumbs.flatMap((c, i) => (i === 0 ? [c] : [sep, c]));
  return html`<div class="breadcrumb">${joined}</div>`;
}

function branchPill(ref: string) {
  return html`<span class="branch">⎇ ${ref}</span>`;
}

export function renderRepoIndex(repos: string[], user?: string) {
  const rows =
    repos.length === 0
      ? html`<tr><td class="empty">No repositories yet. Push one with <code>git push</code>.</td></tr>`
      : repos.map(
          (r) => html`<tr>
            <td class="icon">${icon("repo")}</td>
            <td><a href="${urlPath(r)}">${r}</a></td>
          </tr>`,
        );
  const body = html`${topbar(user)}
    <div class="breadcrumb">Repositories</div>
    <div class="panel"><table class="listing">${rows}</table></div>
    <footer>git objects served straight from Postgres — a Neon Function.</footer>`;
  return shell("neon-git", body);
}

export function renderTree(
  repo: string,
  ref: string,
  parts: string[],
  entries: TreeEntry[],
  user?: string,
) {
  const byName = (a: TreeEntry, b: TreeEntry) => a.name.localeCompare(b.name);
  const dirs = entries.filter((e) => e.type === "tree").sort(byName);
  const files = entries.filter((e) => e.type !== "tree").sort(byName);

  const rows: (HtmlEscapedString | Promise<HtmlEscapedString>)[] = [];

  if (parts.length > 0) {
    const parent = parts.slice(0, -1);
    rows.push(html`<tr>
      <td class="icon">${icon("up")}</td>
      <td><a href="${treeHref(repo, ref, parent)}" class="muted">..</a></td>
    </tr>`);
  }
  for (const d of dirs) {
    rows.push(html`<tr>
      <td class="icon">${icon("dir")}</td>
      <td><a href="${treeHref(repo, ref, [...parts, d.name])}">${d.name}</a></td>
    </tr>`);
  }
  for (const f of files) {
    rows.push(html`<tr>
      <td class="icon">${icon(f.type === "commit" ? "submodule" : "file")}</td>
      <td><a href="${blobHref(repo, ref, [...parts, f.name])}">${f.name}</a></td>
    </tr>`);
  }
  if (rows.length === 0) {
    rows.push(html`<tr><td class="empty">empty tree</td></tr>`);
  }

  const body = html`${topbar(user)}
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      ${breadcrumb(repo, ref, parts, false)} ${branchPill(ref)}
    </div>
    <div class="panel"><table class="listing">${rows}</table></div>`;
  const title = `${repo}${parts.length ? "/" + parts.join("/") : ""} at ${ref}`;
  return shell(title, body);
}

function isBinary(data: Buffer): boolean {
  const n = Math.min(data.length, BINARY_SNIFF);
  for (let i = 0; i < n; i++) if (data[i] === 0) return true;
  return false;
}

// `data` is null only for the image path (bytes skipped to avoid a wasted S3
// fetch); `size` is always the real byte length.
export function renderBlob(
  repo: string,
  ref: string,
  parts: string[],
  data: Buffer | null,
  size: number,
  user?: string,
) {
  const raw_ = rawHref(repo, ref, parts);
  const sizeLabel = `${size} B`;

  const fileName = parts[parts.length - 1] ?? "";
  const imgMime = imageMime(fileName);

  let content: HtmlEscapedString | Promise<HtmlEscapedString>;
  if (imgMime) {
    // Render the image inline. The <img> fetches the bytes from the raw route
    // (served with the real image Content-Type); the blob page's CSP allows
    // `img-src 'self'`. Works the same whether the blob is inline in Postgres
    // or offloaded to S3 — the raw route resolves either transparently. We
    // don't hold the bytes here (data is null), so this costs no extra fetch.
    content = html`<div class="imgview"><img src="${raw_}" alt="${fileName}" /></div>`;
  } else if (data === null || data.length === 0) {
    content = html`<div class="empty">empty file</div>`;
  } else if (isBinary(data)) {
    content = html`<div class="notice">Binary file (${data.length} bytes) — <a href="${raw_}">view raw</a></div>`;
  } else if (data.length > MAX_INLINE) {
    content = html`<div class="notice">File too large to display (${data.length} bytes) — <a href="${raw_}">view raw</a></div>`;
  } else {
    const text = data.toString("utf8");
    const lines = text.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const rows = lines.map(
      (line, i) => html`<tr><td class="ln">${i + 1}</td><td class="lc">${line}</td></tr>`,
    );
    content = html`<table class="code"><tbody>${rows}</tbody></table>`;
  }

  const body = html`${topbar(user)}
    ${breadcrumb(repo, ref, parts, true)}
    <div class="panel">
      <div class="blobbar"><span>${sizeLabel}</span><a class="btn" href="${raw_}">Raw</a></div>
      ${content}
    </div>`;
  const title = `${parts.join("/")} at ${ref} · ${repo}`;
  return shell(title, body);
}

export function renderNotFound(message: string) {
  const body = html`${topbar()}
    <div class="panel">
      <div class="notice">
        <p><strong>404</strong> — ${message}</p>
        <p><a href="/">← Browse all repositories</a></p>
      </div>
    </div>`;
  return shell("Not found · neon-git", body);
}
