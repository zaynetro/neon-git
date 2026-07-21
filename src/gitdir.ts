// Build a minimal in-memory `.git` scaffold in memfs for isomorphic-git to
// operate against. isomorphic-git needs both `dir` and `gitdir` plus a real
// gitdir layout (HEAD, config, objects/, refs/).

import { Volume, createFsFromVolume } from "memfs";

export const DIR = "/repo";
export const GITDIR = "/repo/.git";

export type Memgit = {
  fs: any; // FsClient shape (.promises-style) expected by isomorphic-git
  dir: string;
  gitdir: string;
  cache: Record<string, unknown>;
};

export async function makeMemgit(defaultBranch = "main"): Promise<Memgit> {
  const vol = new Volume();
  const ffv = createFsFromVolume(vol);
  const fs = ffv.promises;

  await fs.mkdir(`${GITDIR}/objects/pack`, { recursive: true });
  await fs.mkdir(`${GITDIR}/objects/info`, { recursive: true });
  await fs.mkdir(`${GITDIR}/refs/heads`, { recursive: true });
  await fs.mkdir(`${GITDIR}/refs/tags`, { recursive: true });
  await fs.writeFile(`${GITDIR}/HEAD`, `ref: refs/heads/${defaultBranch}\n`);
  await fs.writeFile(
    `${GITDIR}/config`,
    "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n",
  );

  // isomorphic-git expects a FsClient with promises-style methods directly
  // (readFile/writeFile/mkdir/...). memfs's ffv.promises provides exactly that.
  return { fs, dir: DIR, gitdir: GITDIR, cache: {} };
}
