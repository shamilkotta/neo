import { type AgentSummary, type DebugDump, NeoClient } from "@neo/client";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Logo } from "../App";
import { errorText } from "../lib/format";
import { apiUrl, loadToken } from "../lib/session";
import { Spinner } from "../ui/Avatar";
import { Button } from "../ui/Button";
import { Timeline } from "./Timeline";

type Loaded =
  | { state: "loading" }
  | { state: "ready"; dump: DebugDump }
  | { state: "failed"; error: string };

function savedClient() {
  const url = apiUrl();
  const token = loadToken(url);
  return token ? new NeoClient({ url, token }) : undefined;
}

export function DebugApp() {
  const [client] = useState(savedClient);
  const [loaded, setLoaded] = useState<Loaded>(() =>
    client
      ? { state: "loading" }
      : { state: "failed", error: "Sign in to the app first." },
  );
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [agentId, setAgentId] = useState("");

  const loadAgent = useCallback(
    (agent: AgentSummary) => {
      if (!client) return;
      setAgentId(agent.id);
      setLoaded({ state: "loading" });
      history.replaceState(
        null,
        "",
        `/debug?agent=${encodeURIComponent(agent.name)}`,
      );
      client
        .agent(agent.id)
        .debugDump()
        .then(
          (dump) => setLoaded({ state: "ready", dump }),
          (e) => setLoaded({ state: "failed", error: errorText(e) }),
        );
    },
    [client],
  );

  useEffect(() => {
    if (!client) return;
    client.agents().then(
      (list) => {
        setAgents(list);
        const wanted = new URLSearchParams(location.search).get("agent");
        const pick =
          list.find((a) => a.id === wanted || a.name === wanted) ??
          list.find((a) => a.primary) ??
          list[0];
        if (pick) loadAgent(pick);
        else setLoaded({ state: "failed", error: "No agents yet" });
      },
      (e) => setLoaded({ state: "failed", error: errorText(e) }),
    );
  }, [client, loadAgent]);

  const selected = agents.find((a) => a.id === agentId);

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <header className="border-b border-line">
        <div className="mx-auto flex max-w-[1100px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
          <div className="flex items-baseline gap-2">
            <Logo className="text-[22px]" />
            <span className="text-[13px] font-medium text-muted">debug</span>
          </div>
          {loaded.state === "ready" && (
            <div className="min-w-0 text-[12.5px] text-muted">
              {new Date(loaded.dump.generatedAt).toLocaleString()}
            </div>
          )}
          {agents.length > 0 && (
            <div className="ml-auto flex items-center gap-2">
              <select
                value={agentId}
                onChange={(e) => {
                  const agent = agents.find((a) => a.id === e.target.value);
                  if (agent) loadAgent(agent);
                }}
                className="h-9 rounded-[10px] border border-line bg-raised px-2.5 text-[13px]"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <Button
                aria-label="Reload"
                icon={<RefreshCw className="size-4" />}
                onClick={() => selected && loadAgent(selected)}
              />
            </div>
          )}
        </div>
      </header>
      <Body loaded={loaded} />
    </div>
  );
}

function Body({ loaded }: { loaded: Loaded }) {
  switch (loaded.state) {
    case "ready":
      return <Timeline dump={loaded.dump} />;
    case "loading":
      return (
        <div className="flex justify-center py-24 text-muted">
          <Spinner />
        </div>
      );
    case "failed":
      return (
        <p className="mx-auto max-w-md px-4 py-24 text-center text-[13.5px] text-danger">
          {loaded.error}
        </p>
      );
    default: {
      const exhaustive: never = loaded;
      return exhaustive;
    }
  }
}
