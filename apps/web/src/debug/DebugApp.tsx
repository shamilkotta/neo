import {
  type AgentClient,
  type AgentSummary,
  type DebugCursor,
  type DebugOverview,
  NeoClient,
  type TimelineEvent,
} from "@neo/client";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Logo } from "../App";
import { cn, errorText } from "../lib/format";
import { apiUrl, loadToken } from "../lib/session";
import { Spinner } from "../ui/Avatar";
import { Button } from "../ui/Button";
import { Files } from "./Files";
import { Timeline } from "./Timeline";

type View = "timeline" | "files";

type Loaded =
  | { state: "loading" }
  | {
      state: "ready";
      overview: DebugOverview;
      events: TimelineEvent[];
      next: DebugCursor | null;
      moreError: string | null;
    }
  | { state: "failed"; error: string };

type Agents =
  | { state: "loading" }
  | { state: "ready"; list: AgentSummary[] }
  | { state: "failed"; error: string };

function savedClient() {
  const url = apiUrl();
  const token = loadToken(url);
  return token ? new NeoClient({ url, token }) : undefined;
}

const params = () => new URLSearchParams(location.search);

function writeUrl(agent: AgentSummary, view: View, path: string | null) {
  const next = new URLSearchParams({ agent: agent.name });
  if (view === "files") next.set("view", "files");
  if (view === "files" && path && path !== "/") next.set("path", path);
  history.replaceState(null, "", `/debug?${next}`);
}

export function DebugApp() {
  const [client] = useState(savedClient);
  const [agents, setAgents] = useState<Agents>(() =>
    client
      ? { state: "loading" }
      : { state: "failed", error: "Sign in to the app first." },
  );
  const [agentId, setAgentId] = useState("");
  const [view, setView] = useState<View>(() =>
    params().get("view") === "files" ? "files" : "timeline",
  );
  const [path, setPath] = useState(() => params().get("path") ?? "/");
  const [generation, setGeneration] = useState(0);

  const list = agents.state === "ready" ? agents.list : [];
  const selected = list.find((a) => a.id === agentId);
  const api = useMemo(
    () => (client && selected ? client.agent(selected.id) : undefined),
    [client, selected],
  );

  useEffect(() => {
    if (!client) return;
    client.agents().then(
      (found) => {
        const wanted = params().get("agent");
        const pick =
          found.find((a) => a.id === wanted || a.name === wanted) ??
          found.find((a) => a.primary) ??
          found[0];
        if (!pick)
          return setAgents({ state: "failed", error: "No agents yet" });
        setAgents({ state: "ready", list: found });
        setAgentId(pick.id);
      },
      (e) => setAgents({ state: "failed", error: errorText(e) }),
    );
  }, [client]);

  useEffect(() => {
    if (selected) writeUrl(selected, view, path);
  }, [selected, view, path]);

  const pickAgent = (id: string) => {
    setAgentId(id);
    setPath("/");
  };

  return (
    <div className="flex h-full flex-col bg-bg">
      <header className="shrink-0 border-b border-line">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
          <div className="flex items-baseline gap-2">
            <Logo className="text-[22px]" />
            <span className="text-[13px] font-medium text-muted">debug</span>
          </div>
          {selected && (
            <nav className="flex rounded-[10px] border border-line bg-sunken p-0.5">
              {(["timeline", "files"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setView(v)}
                  className={cn(
                    "h-7 rounded-lg px-3 text-[12.5px] font-medium capitalize transition-colors",
                    view === v
                      ? "bg-raised text-fg shadow-[0_1px_0_var(--line)]"
                      : "text-muted hover:text-fg",
                  )}
                >
                  {v}
                </button>
              ))}
            </nav>
          )}
          {selected && (
            <div className="ml-auto flex items-center gap-2">
              <div className="relative">
                <select
                  aria-label="Agent"
                  value={agentId}
                  onChange={(e) => pickAgent(e.target.value)}
                  className="h-9 max-w-48 cursor-pointer appearance-none truncate rounded-[10px] border border-line bg-raised pr-8 pl-3 text-[13px] font-medium shadow-[0_1px_0_var(--line)] transition-colors outline-none hover:border-line-strong hover:bg-hover focus-visible:border-line-strong"
                >
                  {list.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted" />
              </div>
              <Button
                aria-label="Reload"
                icon={<RefreshCw className="size-4" />}
                onClick={() => setGeneration((g) => g + 1)}
              />
            </div>
          )}
        </div>
      </header>
      {api && selected ? (
        view === "timeline" ? (
          <TimelineView key={`${selected.id}:${generation}`} api={api} />
        ) : (
          <Files
            key={`${selected.id}:${generation}`}
            api={api}
            path={path}
            onPath={setPath}
          />
        )
      ) : agents.state === "failed" ? (
        <Failed error={agents.error} />
      ) : (
        <Loading />
      )}
    </div>
  );
}

function TimelineView({ api }: { api: AgentClient }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    Promise.all([api.debugOverview(), api.debugEvents()]).then(
      ([overview, page]) =>
        alive.current &&
        setLoaded({
          state: "ready",
          overview,
          events: page.events,
          next: page.next,
          moreError: null,
        }),
      (e) =>
        alive.current && setLoaded({ state: "failed", error: errorText(e) }),
    );
    return () => {
      alive.current = false;
    };
  }, [api]);

  const loadMore = useCallback(async () => {
    if (loaded.state !== "ready" || !loaded.next) return;
    try {
      const page = await api.debugEvents({ before: loaded.next });
      if (!alive.current) return;
      setLoaded({
        ...loaded,
        events: [...loaded.events, ...page.events],
        next: page.next,
        moreError: null,
      });
    } catch (e) {
      if (alive.current) setLoaded({ ...loaded, moreError: errorText(e) });
    }
  }, [api, loaded]);

  switch (loaded.state) {
    case "ready":
      return (
        <Timeline
          overview={loaded.overview}
          events={loaded.events}
          more={loaded.next !== null}
          moreError={loaded.moreError}
          onMore={loadMore}
        />
      );
    case "loading":
      return <Loading />;
    case "failed":
      return <Failed error={loaded.error} />;
    default: {
      const exhaustive: never = loaded;
      return exhaustive;
    }
  }
}

function Loading() {
  return (
    <div className="flex justify-center py-24 text-muted">
      <Spinner />
    </div>
  );
}

export function Failed({ error }: { error: string }) {
  return (
    <p className="mx-auto max-w-md px-4 py-24 text-center text-[13.5px] text-danger">
      {error}
    </p>
  );
}
