import type { DebugOverview, TimelineEvent } from "@neo/client";
import { ChevronRight, CircleAlert, Search, Wrench, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn, dayLabel, hue } from "../lib/format";
import { Spinner } from "../ui/Avatar";
import {
  describe,
  type Described,
  type Detail,
  GROUPS,
  type Group,
  groupColor,
  type Part,
  turnOf,
} from "./describe";

interface Row {
  key: string;
  at: number;
  event: TimelineEvent;
  turnId: string | null;
  item: Described;
}

const time = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }) + `.${String(at % 1000).padStart(3, "0")}`;

function gap(ms: number) {
  if (ms < 1) return "";
  if (ms < 1000) return `+${ms}ms`;
  if (ms < 60_000) return `+${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `+${Math.round(ms / 60_000)}m`;
  return `+${(ms / 3_600_000).toFixed(1)}h`;
}

const turnColor = (id: string) => `oklch(0.72 0.12 ${hue(id)})`;
const shortId = (id: string) => id.slice(-6);

function rowsOf(events: TimelineEvent[]) {
  const rows: Row[] = [];
  events.forEach((event, i) =>
    describe(event).forEach((item, j) =>
      rows.push({
        key: `${i}.${j}`,
        at: event.at,
        event,
        turnId: turnOf(event),
        item,
      }),
    ),
  );
  return rows;
}

export function Timeline({
  overview,
  events,
  more,
  moreError,
  onMore,
}: {
  overview: DebugOverview;
  events: TimelineEvent[];
  more: boolean;
  moreError: string | null;
  onMore: () => Promise<void>;
}) {
  const rows = useMemo(() => rowsOf(events), [events]);
  const [hidden, setHidden] = useState<Set<Group>>(new Set());
  const [query, setQuery] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [turn, setTurn] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());

  const counts = useMemo(() => {
    const byGroup = new Map<Group, number>();
    for (const r of rows)
      byGroup.set(r.item.group, (byGroup.get(r.item.group) ?? 0) + 1);
    return byGroup;
  }, [rows]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(
      (r) =>
        !hidden.has(r.item.group) &&
        (!errorsOnly || r.item.tone === "error") &&
        (!turn || r.turnId === turn) &&
        (!q ||
          `${r.item.title} ${r.item.summary}`.toLowerCase().includes(q) ||
          JSON.stringify(r.event).toLowerCase().includes(q)),
    );
  }, [rows, hidden, query, errorsOnly, turn]);

  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const filter = (
    key: string,
    on: boolean,
    onClick: () => void,
    dot: string,
    label: string,
    count?: number,
  ) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12.5px] transition-colors hover:bg-hover",
        on ? "text-fg" : "text-faint",
      )}
    >
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ background: on ? dot : "var(--line-strong)" }}
      />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined && (
        <span className="tabular-nums text-faint">{count}</span>
      )}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
      <aside className="shrink-0 border-b border-line px-4 py-4 md:w-[300px] md:overflow-y-auto md:border-r md:border-b-0 md:px-3">
        <Stats overview={overview} events={events} rows={rows} />
        <div className="mt-5 flex h-8 items-center gap-2 rounded-lg border border-line bg-raised px-2.5 focus-within:border-line-strong">
          <Search className="size-3.5 shrink-0 text-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search everything"
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint"
          />
        </div>
        <div className="mt-4 mb-1 px-2 text-[11.5px] text-faint">Show</div>
        <div className="grid grid-cols-2 gap-x-1 md:grid-cols-1">
          {GROUPS.filter((g) => counts.get(g.id)).map((g) =>
            filter(
              g.id,
              !hidden.has(g.id),
              () =>
                setHidden((h) => {
                  const next = new Set(h);
                  if (next.has(g.id)) next.delete(g.id);
                  else next.add(g.id);
                  return next;
                }),
              g.color,
              g.label,
              counts.get(g.id),
            ),
          )}
        </div>
        <div className="mt-3 border-t border-line pt-3">
          <button
            type="button"
            onClick={() => setErrorsOnly((e) => !e)}
            className={cn(
              "flex h-7 w-full items-center gap-2 rounded-md px-2 text-[12.5px] transition-colors",
              errorsOnly
                ? "bg-danger/10 text-danger"
                : "text-muted hover:bg-hover hover:text-fg",
            )}
          >
            <CircleAlert className="size-3.5" /> Errors only
          </button>
          {turn && (
            <button
              type="button"
              onClick={() => setTurn(null)}
              className="mt-1 flex h-7 w-full items-center gap-2 rounded-md bg-raised px-2 text-[12.5px] hover:bg-hover"
            >
              <span
                className="size-2 rounded-full"
                style={{ background: turnColor(turn) }}
              />
              <span className="flex-1 text-left">Turn {shortId(turn)}</span>
              <X className="size-3.5 text-faint" />
            </button>
          )}
        </div>
      </aside>

      <main className="min-w-0 flex-1 pb-24 md:overflow-y-auto">
        <div className="sticky top-0 z-10 flex h-10 items-center justify-between border-b border-line bg-bg/90 px-4 text-[12px] text-faint backdrop-blur md:pr-6">
          <span className="tabular-nums">
            {visible.length} of {rows.length}
            {more ? " loaded" : ""} events
          </span>
          <span className="flex gap-3">
            <button
              type="button"
              className="hover:text-fg"
              onClick={() => setOpen(new Set(visible.map((r) => r.key)))}
            >
              Expand all
            </button>
            <button
              type="button"
              className="hover:text-fg"
              onClick={() => setOpen(new Set())}
            >
              Collapse all
            </button>
          </span>
        </div>
        <div className="pr-4 md:pr-6">
          <ol className="mt-2">
            {visible.map((row, i) => {
              const newer = visible[i - 1];
              const older = visible[i + 1];
              const newDay = !newer || dayLabel(newer.at) !== dayLabel(row.at);
              return (
                <li
                  key={row.key}
                  className="[content-visibility:auto] [contain-intrinsic-size:auto_44px]"
                >
                  {newDay && (
                    <div className="mt-5 mb-1 pl-[104px] text-[11.5px] font-medium tracking-wide text-faint uppercase">
                      {dayLabel(row.at)}
                    </div>
                  )}
                  <EventRow
                    row={row}
                    delta={older ? gap(row.at - older.at) : ""}
                    open={open.has(row.key)}
                    onToggle={() => setOpen((o) => toggle(o, row.key))}
                    onTurn={setTurn}
                  />
                </li>
              );
            })}
          </ol>
          {more ? (
            <More key={events.length} error={moreError} onMore={onMore} />
          ) : (
            visible.length === 0 && (
              <p className="py-16 text-center text-[13px] text-muted">
                Nothing matches.
              </p>
            )
          )}
        </div>
      </main>
    </div>
  );
}

function More({
  error,
  onMore,
}: {
  error: string | null;
  onMore: () => Promise<void>;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || error) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        setLoading(true);
        void onMore().finally(() => setLoading(false));
      },
      { rootMargin: "0px 0px 800px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [error, onMore]);

  return (
    <div ref={sentinel} className="flex justify-center py-8 text-muted">
      {error ? (
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            void onMore().finally(() => setLoading(false));
          }}
          className="text-[13px] text-danger hover:underline"
        >
          {loading ? <Spinner /> : `${error}. Retry`}
        </button>
      ) : (
        <Spinner />
      )}
    </div>
  );
}

function Stats({
  overview,
  events,
  rows,
}: {
  overview: DebugOverview;
  events: TimelineEvent[];
  rows: Row[];
}) {
  const turns = events.filter((e) => e.kind === "turn_started").length;
  const calls = rows.filter((r) => r.item.group === "tool").length;
  const errors = rows.filter((r) => r.item.tone === "error").length;
  let input = 0;
  let output = 0;
  let cost = 0;
  for (const r of rows)
    for (const d of r.item.details)
      if (d.kind === "usage") {
        input += d.usage.input;
        output += d.usage.output;
        cost += d.usage.cost?.total ?? 0;
      }
  const stat = (label: string, value: string, tone?: string) => (
    <div className="min-w-0">
      <div className="text-[11.5px] text-faint">{label}</div>
      <div
        className={cn("truncate text-[15px] font-medium tabular-nums", tone)}
      >
        {value}
      </div>
    </div>
  );
  const k = (n: number) =>
    n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-3 px-2 sm:grid-cols-3 md:grid-cols-2">
      {stat(
        "Model",
        overview.model
          ? `${overview.model.provider}/${overview.model.modelId}`
          : "none",
      )}
      {stat("Turns", String(turns))}
      {stat("Tool runs", String(calls))}
      {stat("Errors", String(errors), errors ? "text-danger" : undefined)}
      {stat("Tokens in / out", `${k(input)} / ${k(output)}`)}
      {stat("Cost", cost ? `$${cost.toFixed(4)}` : "–")}
      <div className="col-span-full text-[11.5px] text-faint">
        Snapshot {new Date(overview.generatedAt).toLocaleString()}
      </div>
    </div>
  );
}

function EventRow({
  row,
  delta,
  open,
  onToggle,
  onTurn,
}: {
  row: Row;
  delta: string;
  open: boolean;
  onToggle: () => void;
  onTurn: (id: string) => void;
}) {
  const { item, turnId } = row;
  const color = groupColor(item.group);
  const dream = row.event.kind === "entry" && row.event.thread.kind === "dream";
  return (
    <div className="group relative grid grid-cols-[96px_16px_1fr] gap-x-2">
      <div className="pt-[9px] text-right font-mono text-[11px] leading-tight text-faint tabular-nums">
        {time(row.at)}
        {delta && <div className="text-[10px] opacity-70">{delta}</div>}
      </div>
      <div className="relative flex justify-center">
        <span className="absolute inset-y-0 w-px bg-line" />
        <span
          className="relative mt-[13px] size-2 rounded-full ring-4 ring-bg"
          style={{ background: color }}
        />
      </div>
      <div
        className={cn(
          "min-w-0 border-l-2 py-1 pl-3",
          turnId ? "" : "border-transparent",
        )}
        style={turnId ? { borderColor: turnColor(turnId) } : undefined}
      >
        <div className="flex min-w-0 items-baseline rounded-md hover:bg-hover">
          <button
            type="button"
            onClick={onToggle}
            className="flex min-w-0 flex-1 items-baseline gap-2 px-1.5 py-1 text-left"
          >
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 translate-y-0.5 text-faint transition-transform",
                open && "rotate-90",
              )}
            />
            <span
              className={cn(
                "shrink-0 text-[13px] font-medium",
                item.tone === "error" && "text-danger",
                item.tone === "warn" && "text-warn",
                item.tone === "muted" && "text-muted",
              )}
            >
              {item.title}
            </span>
            {dream && (
              <span className="shrink-0 rounded bg-sunken px-1 text-[10.5px] text-muted">
                dream
              </span>
            )}
            <span className="min-w-0 truncate text-[12.5px] text-muted">
              {item.summary}
            </span>
          </button>
          {turnId && (
            <button
              type="button"
              onClick={() => onTurn(turnId)}
              className="shrink-0 px-1.5 font-mono text-[10.5px] text-faint opacity-0 group-hover:opacity-100 hover:text-fg focus-visible:opacity-100"
              title="Show only this turn"
            >
              {shortId(turnId)}
            </button>
          )}
        </div>
        {open && (
          <div className="animate-in mt-1 mb-3 ml-6 space-y-2">
            {item.details.map((d, i) => (
              <DetailView key={i} detail={d} />
            ))}
            <Raw value={row.event} />
          </div>
        )}
      </div>
    </div>
  );
}

function Block({
  label,
  tone,
  children,
}: {
  label?: string;
  tone?: "error" | "muted" | undefined;
  children: string;
}) {
  return (
    <div>
      {label && (
        <div className="mb-1 text-[11px] font-medium text-faint">{label}</div>
      )}
      <pre
        className={cn(
          "max-h-[480px] overflow-auto rounded-lg border px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words",
          tone === "error"
            ? "border-danger/25 bg-danger/5 text-danger"
            : "border-line bg-sunken text-fg",
        )}
      >
        {children}
      </pre>
    </div>
  );
}

function PartView({ part }: { part: Part }) {
  if ("text" in part && typeof part.text === "string")
    return <Block>{part.text}</Block>;
  if ("thinking" in part && typeof part.thinking === "string")
    return (
      <Block label="Thinking" tone="muted">
        {part.thinking}
      </Block>
    );
  if ("name" in part && typeof part.name === "string" && "arguments" in part)
    return (
      <div>
        <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-faint">
          <Wrench className="size-3" /> {part.name}
        </div>
        <Block>{JSON.stringify(part.arguments, null, 2)}</Block>
      </div>
    );
  return <Block label={part.type}>{JSON.stringify(part, null, 2)}</Block>;
}

function DetailView({ detail }: { detail: Detail }) {
  switch (detail.kind) {
    case "text":
      return detail.text ? (
        <Block
          {...(detail.label ? { label: detail.label } : {})}
          tone={detail.tone}
        >
          {detail.text}
        </Block>
      ) : null;
    case "parts":
      return (
        <>
          {detail.parts.map((p, i) => (
            <PartView key={i} part={p} />
          ))}
        </>
      );
    case "usage": {
      const u = detail.usage;
      const bits = [
        detail.model,
        `${u.input} in`,
        `${u.output} out`,
        u.cacheRead ? `${u.cacheRead} cache read` : undefined,
        u.cacheWrite ? `${u.cacheWrite} cache write` : undefined,
        u.cost?.total ? `$${u.cost.total.toFixed(5)}` : undefined,
        detail.durationMs !== undefined
          ? `${(detail.durationMs / 1000).toFixed(2)}s`
          : undefined,
      ].filter(Boolean);
      return (
        <div className="font-mono text-[11px] text-faint">
          {bits.join(" · ")}
        </div>
      );
    }
    default: {
      const exhaustive: never = detail;
      return exhaustive;
    }
  }
}

function Raw({ value }: { value: unknown }) {
  const [shown, setShown] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={() => setShown((s) => !s)}
        className="text-[11px] text-faint hover:text-fg"
      >
        {shown ? "Hide raw" : "Raw JSON"}
      </button>
      {shown && (
        <div className="mt-1">
          <Block>{JSON.stringify(value, null, 2)}</Block>
        </div>
      )}
    </div>
  );
}
