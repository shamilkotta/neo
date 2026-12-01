import { joinPath, normalizePath, type Vfs } from "../vfs/vfs";

export const WIKI_ROOT = "/memory";
export const WIKI_INDEX = `${WIKI_ROOT}/index.md`;
export const WIKI_BUDGET_BYTES = 256 * 1024;
export const INDEX_PROMPT_BYTES = 4096;
const PAGE_READ_MAX = 64 * 1024;
const LINK = /\[[^\]]*\]\(([^)\s#]+)(?:#[^)]*)?\)/g;

export interface WikiHit {
  path: string;
  line: number;
  excerpt: string;
}

export interface WikiHealth {
  pages: number;
  bytes: number;
  budget: number;
  dangling: { from: string; to: string }[];
  orphans: string[];
}

const isPage = (path: string) => path.endsWith(".md");

async function pages(vfs: Vfs) {
  if (!(await vfs.exists(WIKI_ROOT))) return [];
  const found = await vfs.walk(WIKI_ROOT);
  return found.filter((s) => s.kind === "file" && isPage(s.path));
}

async function text(vfs: Vfs, path: string) {
  return new TextDecoder().decode(await vfs.readFile(path));
}

export async function indexForPrompt(vfs: Vfs) {
  if (!(await vfs.exists(WIKI_INDEX))) return undefined;
  const bytes = await vfs.readFile(WIKI_INDEX);
  if (bytes.byteLength <= INDEX_PROMPT_BYTES)
    return new TextDecoder().decode(bytes);
  const head = new TextDecoder().decode(bytes.slice(0, INDEX_PROMPT_BYTES));
  return `${head.slice(0, head.lastIndexOf("\n"))}\n… (the index goes on; read ${WIKI_INDEX} for the rest)`;
}

export async function searchWiki(vfs: Vfs, query: string, limit: number) {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1);
  if (terms.length === 0) return [];
  const hits: (WikiHit & { score: number })[] = [];
  for (const page of await pages(vfs)) {
    if (page.size > PAGE_READ_MAX) continue;
    const lines = (await text(vfs, page.path)).split("\n");
    lines.forEach((line, i) => {
      const words = line.toLowerCase().split(/[^\p{L}\p{N}]+/u);
      const score = terms.filter((t) =>
        words.some((w) => w.startsWith(t)),
      ).length;
      if (score > 0)
        hits.push({
          path: page.path,
          line: i + 1,
          excerpt: line.trim().slice(0, 240),
          score,
        });
    });
  }
  return hits
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _, ...hit }) => hit);
}

export async function wikiHealth(vfs: Vfs): Promise<WikiHealth> {
  const all = await pages(vfs);
  const known = new Set(all.map((p) => p.path));
  const linked = new Set<string>();
  const dangling: WikiHealth["dangling"] = [];
  for (const page of all) {
    if (page.size > PAGE_READ_MAX) continue;
    const dir = page.path.slice(0, page.path.lastIndexOf("/")) || "/";
    for (const match of (await text(vfs, page.path)).matchAll(LINK)) {
      const href = match[1] ?? "";
      if (/^[a-z]+:/i.test(href) || !isPage(href)) continue;
      const to = normalizePath(joinPath(dir, href));
      if (!to.startsWith(`${WIKI_ROOT}/`)) continue;
      if (to !== page.path) linked.add(to);
      if (!known.has(to)) dangling.push({ from: page.path, to });
    }
  }
  return {
    pages: all.length,
    bytes: all.reduce((n, p) => n + p.size, 0),
    budget: WIKI_BUDGET_BYTES,
    dangling,
    orphans: all
      .map((p) => p.path)
      .filter((p) => p !== WIKI_INDEX && !linked.has(p)),
  };
}
