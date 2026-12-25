import type { AgentClient, DebugDirectory, DebugFile } from "@neo/client";
import {
  ChevronRight,
  Download,
  File,
  FileText,
  Folder,
  FolderOpen,
  Image,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Markdown } from "../chat/Markdown";
import { bytes, cn, errorText } from "../lib/format";
import { attempt } from "../lib/toast";
import { Spinner } from "../ui/Avatar";
import { Button } from "../ui/Button";

type Listing =
  | { state: "ready"; entries: DebugFile[]; next: string | null; more: boolean }
  | { state: "failed"; error: string };

const ROOT: DebugFile = {
  path: "/",
  name: "/",
  kind: "directory",
  size: 0,
  mtimeMs: 0,
};

const ROLES: Record<string, string> = {
  "/memory": "wiki",
  "/user": "user files",
  "/attachments": "uploads",
  "/shared": "every agent",
  "/tmp": "scratch",
};

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
};

const PREVIEW_MAX = 8 * 1024 * 1024;
const TEXT_SHOWN = 512 * 1024;
const HEX_SHOWN = 4096;

const extension = (name: string) =>
  name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : "";

const parentOf = (path: string) =>
  path === "/" ? "/" : path.slice(0, path.lastIndexOf("/")) || "/";

function ancestors(path: string) {
  const found = ["/"];
  let at = "";
  for (const part of path.split("/").filter(Boolean)) {
    at += `/${part}`;
    found.push(at);
  }
  return found;
}

const stamp = (ms: number) =>
  ms > 0 &&
  new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

export function Files({
  api,
  path,
  onPath,
}: {
  api: AgentClient;
  path: string;
  onPath: (path: string) => void;
}) {
  const [listings, setListings] = useState<Map<string, Listing>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(ancestors(parentOf(path))),
  );

  const requested = useRef(new Set<string>());

  const fetchPage = useCallback(
    async (dir: string, after?: string) => {
      let page: DebugDirectory;
      try {
        page = await api.debugFiles(dir, after);
      } catch (e) {
        setListings((all) =>
          new Map(all).set(dir, { state: "failed", error: errorText(e) }),
        );
        return;
      }
      setListings((all) => {
        const current = all.get(dir);
        const before =
          after && current?.state === "ready" ? current.entries : [];
        return new Map(all).set(dir, {
          state: "ready",
          entries: [...before, ...page.entries],
          next: page.next,
          more: false,
        });
      });
    },
    [api],
  );

  const more = (dir: string, after: string) => {
    setListings((all) => {
      const current = all.get(dir);
      return current?.state === "ready"
        ? new Map(all).set(dir, { ...current, more: true })
        : all;
    });
    void fetchPage(dir, after);
  };

  const known = useMemo(() => {
    const byPath = new Map<string, DebugFile>([["/", ROOT]]);
    for (const listing of listings.values())
      if (listing.state === "ready")
        for (const entry of listing.entries) byPath.set(entry.path, entry);
    return byPath;
  }, [listings]);

  const open = (entry: DebugFile) => {
    onPath(entry.path);
    if (entry.kind !== "directory") return;
    setExpanded((all) => {
      const next = new Set(all);
      if (next.has(entry.path) && entry.path === path) next.delete(entry.path);
      else for (const dir of ancestors(entry.path)) next.add(dir);
      return next;
    });
  };

  const current = known.get(path);
  const parentListing = listings.get(parentOf(path));
  const missing = !current && parentListing?.state === "ready";

  const shownDir = current?.kind === "directory" ? current.path : undefined;
  useEffect(() => {
    for (const dir of shownDir ? [...expanded, shownDir] : expanded) {
      if (requested.current.has(dir)) continue;
      requested.current.add(dir);
      void fetchPage(dir);
    }
  }, [expanded, shownDir, fetchPage, requested]);

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside className="max-h-[40vh] shrink-0 overflow-y-auto border-b border-line py-2 md:max-h-none md:w-[300px] md:border-r md:border-b-0">
        <Branch
          dir="/"
          depth={0}
          listings={listings}
          expanded={expanded}
          selected={path}
          onOpen={open}
          onMore={more}
        />
      </aside>
      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <Crumbs path={path} onPath={(p) => open(known.get(p) ?? dirAt(p))} />
        {current?.kind === "directory" ? (
          <DirectoryView listing={listings.get(current.path)} onOpen={open} />
        ) : current ? (
          <FileView key={current.path} api={api} file={current} />
        ) : missing ? (
          <Note tone="danger">{path} isn't listed in its folder.</Note>
        ) : (
          <div className="flex justify-center py-24 text-muted">
            <Spinner />
          </div>
        )}
      </main>
    </div>
  );
}

const dirAt = (path: string): DebugFile => ({
  ...ROOT,
  path,
  name: path.split("/").pop() || "/",
});

function Branch({
  dir,
  depth,
  listings,
  expanded,
  selected,
  onOpen,
  onMore,
}: {
  dir: string;
  depth: number;
  listings: Map<string, Listing>;
  expanded: Set<string>;
  selected: string;
  onOpen: (entry: DebugFile) => void;
  onMore: (dir: string, after: string) => void;
}) {
  const listing = listings.get(dir);
  const indent = { paddingLeft: 12 + depth * 14 };
  if (!listing)
    return (
      <div style={indent} className="py-1 text-faint">
        <Spinner className="size-3.5" />
      </div>
    );
  if (listing.state === "failed")
    return (
      <div style={indent} className="py-1 text-[12px] text-danger">
        {listing.error}
      </div>
    );
  if (listing.entries.length === 0)
    return (
      <div style={indent} className="py-1 text-[12px] text-faint">
        {depth === 0 ? "Nothing here yet" : "empty"}
      </div>
    );
  return (
    <>
      {listing.entries.map((entry) => {
        const isDir = entry.kind === "directory";
        const isOpen = isDir && expanded.has(entry.path);
        return (
          <div key={entry.path}>
            <button
              type="button"
              onClick={() => onOpen(entry)}
              style={indent}
              className={cn(
                "group flex h-7 w-full items-center gap-1.5 pr-3 text-left text-[13px] transition-colors",
                entry.path === selected
                  ? "bg-hover text-fg"
                  : "text-fg/85 hover:bg-hover",
              )}
            >
              <ChevronRight
                className={cn(
                  "size-3.5 shrink-0 text-faint transition-transform",
                  !isDir && "invisible",
                  isOpen && "rotate-90",
                )}
              />
              <EntryIcon entry={entry} open={isOpen} />
              <span className="min-w-0 truncate">{entry.name}</span>
              {depth === 0 && ROLES[entry.path] && (
                <span className="shrink-0 text-[11.5px] text-faint">
                  {ROLES[entry.path]}
                </span>
              )}
              {!isDir && (
                <span className="ml-auto shrink-0 pl-2 text-[11.5px] tabular-nums text-faint">
                  {bytes(entry.size)}
                </span>
              )}
            </button>
            {isOpen && (
              <Branch
                dir={entry.path}
                depth={depth + 1}
                listings={listings}
                expanded={expanded}
                selected={selected}
                onOpen={onOpen}
                onMore={onMore}
              />
            )}
          </div>
        );
      })}
      {listing.next && (
        <button
          type="button"
          disabled={listing.more}
          onClick={() => listing.next && onMore(dir, listing.next)}
          style={{ paddingLeft: 12 + depth * 14 + 20 }}
          className="h-7 text-[12px] text-muted hover:text-fg disabled:opacity-50"
        >
          {listing.more ? "Loading…" : "Show more"}
        </button>
      )}
    </>
  );
}

function EntryIcon({ entry, open }: { entry: DebugFile; open: boolean }) {
  const cls = "size-3.5 shrink-0 text-muted";
  if (entry.kind === "directory")
    return open ? <FolderOpen className={cls} /> : <Folder className={cls} />;
  const ext = extension(entry.name);
  if (IMAGE_TYPES[ext]) return <Image className={cls} />;
  if (["md", "txt", "json", "jsonl", "csv", "log", "yaml", "yml"].includes(ext))
    return <FileText className={cls} />;
  return <File className={cls} />;
}

function Crumbs({
  path,
  onPath,
}: {
  path: string;
  onPath: (path: string) => void;
}) {
  const parts = ancestors(path);
  return (
    <div className="sticky top-0 z-10 flex min-h-12 flex-wrap items-center gap-0.5 border-b border-line bg-bg/90 px-4 font-mono text-[12.5px] backdrop-blur sm:px-6">
      {parts.map((p, i) => (
        <span key={p} className="flex items-center gap-0.5">
          {i > 1 && <span className="text-faint">/</span>}
          <button
            type="button"
            onClick={() => onPath(p)}
            className={cn(
              "rounded px-1 py-0.5 hover:bg-hover",
              i === parts.length - 1 ? "text-fg" : "text-muted",
            )}
          >
            {p === "/" ? "/" : p.split("/").pop()}
          </button>
        </span>
      ))}
    </div>
  );
}

function DirectoryView({
  listing,
  onOpen,
}: {
  listing: Listing | undefined;
  onOpen: (entry: DebugFile) => void;
}) {
  if (!listing)
    return (
      <div className="flex justify-center py-24 text-muted">
        <Spinner />
      </div>
    );
  if (listing.state === "failed")
    return <Note tone="danger">{listing.error}</Note>;
  if (listing.entries.length === 0) return <Note>This folder is empty.</Note>;
  const files = listing.entries.filter((e) => e.kind === "file");
  return (
    <div className="px-4 py-4 sm:px-6">
      <p className="mb-3 text-[12.5px] text-muted">
        {listing.entries.length - files.length} folders · {files.length} files ·{" "}
        {bytes(files.reduce((n, f) => n + f.size, 0))}
        {listing.next && " · more in the tree"}
      </p>
      <div className="overflow-hidden rounded-xl border border-line bg-raised">
        {listing.entries.map((entry) => (
          <button
            key={entry.path}
            type="button"
            onClick={() => onOpen(entry)}
            className="flex h-9 w-full items-center gap-2.5 border-b border-line px-3 text-left text-[13px] last:border-b-0 hover:bg-hover"
          >
            <EntryIcon entry={entry} open={false} />
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            <span className="hidden w-36 shrink-0 text-right text-[12px] tabular-nums text-faint sm:block">
              {stamp(entry.mtimeMs)}
            </span>
            <span className="w-16 shrink-0 text-right text-[12px] tabular-nums text-faint">
              {entry.kind === "file" ? bytes(entry.size) : ""}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

type Content =
  | { state: "loading" }
  | { state: "image"; url: string }
  | { state: "text"; text: string; cut: boolean }
  | { state: "binary"; head: Uint8Array }
  | { state: "failed"; error: string };

function decode(buffer: ArrayBuffer): Content {
  const all = new Uint8Array(buffer);
  const sample = all.subarray(0, 8192);
  if (sample.includes(0))
    return { state: "binary", head: all.subarray(0, HEX_SHOWN) };
  try {
    const shown = all.subarray(0, TEXT_SHOWN);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(shown, {
      stream: all.byteLength > TEXT_SHOWN,
    });
    return { state: "text", text, cut: all.byteLength > TEXT_SHOWN };
  } catch {
    return { state: "binary", head: all.subarray(0, HEX_SHOWN) };
  }
}

function FileView({ api, file }: { api: AgentClient; file: DebugFile }) {
  const [content, setContent] = useState<Content>({ state: "loading" });
  const [raw, setRaw] = useState(false);
  const tooBig = file.size > PREVIEW_MAX;
  const imageType = IMAGE_TYPES[extension(file.name)];
  const markdown = extension(file.name) === "md";

  useEffect(() => {
    if (tooBig) return;
    let gone = false;
    let url: string | undefined;
    api.debugFile(file.path).then(
      async (blob) => {
        if (gone) return;
        if (imageType) {
          url = URL.createObjectURL(new Blob([blob], { type: imageType }));
          return setContent({ state: "image", url });
        }
        const decoded = decode(await blob.arrayBuffer());
        if (!gone) setContent(decoded);
      },
      (e) => !gone && setContent({ state: "failed", error: errorText(e) }),
    );
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, file.path, imageType, tooBig]);

  const download = () =>
    attempt(async () => {
      const href = URL.createObjectURL(await api.debugFile(file.path));
      const a = document.createElement("a");
      a.href = href;
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    });

  return (
    <div className="px-4 py-4 sm:px-6">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-[12.5px] text-muted">
        <span className="tabular-nums">{bytes(file.size)}</span>
        {file.mtimeMs > 0 && <span>modified {stamp(file.mtimeMs)}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {markdown && content.state === "text" && (
            <Button size="sm" variant="ghost" onClick={() => setRaw((r) => !r)}>
              {raw ? "Rendered" : "Source"}
            </Button>
          )}
          <Button
            size="sm"
            icon={<Download className="size-3.5" />}
            onClick={() => void download()}
          >
            Download
          </Button>
        </div>
      </div>
      {tooBig ? (
        <Note>
          Too large to preview ({bytes(file.size)}). Download it instead.
        </Note>
      ) : (
        <Preview content={content} markdown={markdown && !raw} />
      )}
    </div>
  );
}

function Preview({
  content,
  markdown,
}: {
  content: Content;
  markdown: boolean;
}) {
  switch (content.state) {
    case "loading":
      return (
        <div className="flex justify-center py-24 text-muted">
          <Spinner />
        </div>
      );
    case "failed":
      return <Note tone="danger">{content.error}</Note>;
    case "image":
      return (
        <div className="flex justify-center rounded-xl border border-line bg-[repeating-conic-gradient(var(--sunken)_0_25%,var(--raised)_0_50%)] bg-[length:16px_16px] p-6">
          <img src={content.url} alt="" className="max-h-[70vh] max-w-full" />
        </div>
      );
    case "binary":
      return (
        <>
          <Note>Binary file. First {bytes(content.head.byteLength)}:</Note>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-line bg-raised p-4 font-mono text-[12px] leading-[1.6] text-muted">
            {hexdump(content.head)}
          </pre>
        </>
      );
    case "text":
      return (
        <>
          {content.text.length === 0 ? (
            <Note>Empty file.</Note>
          ) : markdown ? (
            <div className="rounded-xl border border-line bg-raised px-6 py-5">
              <Markdown text={content.text} />
            </div>
          ) : (
            <Lines text={content.text} />
          )}
          {content.cut && (
            <Note>
              Showing the first {bytes(TEXT_SHOWN)}. Download for the rest.
            </Note>
          )}
        </>
      );
    default: {
      const exhaustive: never = content;
      return exhaustive;
    }
  }
}

function Lines({ text }: { text: string }) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-raised py-3 font-mono text-[12.5px] leading-[1.65]">
      <table className="border-collapse">
        <tbody>
          {lines.map((line, i) => (
            <tr key={i}>
              <td className="select-none pr-4 pl-4 text-right align-top tabular-nums text-faint">
                {i + 1}
              </td>
              <td className="pr-6 whitespace-pre">{line || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function hexdump(bytesIn: Uint8Array) {
  const rows: string[] = [];
  for (let at = 0; at < bytesIn.byteLength; at += 16) {
    const row = bytesIn.subarray(at, at + 16);
    const hex = [...row].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = [...row]
      .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."))
      .join("");
    rows.push(
      `${at.toString(16).padStart(8, "0")}  ${hex.padEnd(47)}  ${ascii}`,
    );
  }
  return rows.join("\n");
}

function Note({ children, tone }: { children: ReactNode; tone?: "danger" }) {
  return (
    <p
      className={cn(
        "py-3 text-[13px]",
        tone === "danger" ? "text-danger" : "text-muted",
      )}
    >
      {children}
    </p>
  );
}
