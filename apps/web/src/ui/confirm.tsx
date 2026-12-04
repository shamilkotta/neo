import { createStore } from "../lib/store";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

interface Ask {
  title: string;
  body?: string;
  action: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

const asks = createStore<Ask | null>(null);

export const confirm = (ask: Omit<Ask, "resolve">) =>
  new Promise<boolean>((resolve) => asks.set({ ...ask, resolve }));

export function ConfirmHost() {
  const ask = asks.use();
  if (!ask) return null;
  const done = (ok: boolean) => {
    asks.set(null);
    ask.resolve(ok);
  };
  return (
    <Dialog
      open
      onClose={() => done(false)}
      title={ask.title}
      description={ask.body}
    >
      <div className="flex justify-end gap-2">
        <Button onClick={() => done(false)}>Cancel</Button>
        <Button
          autoFocus
          variant={ask.danger ? "danger" : "primary"}
          onClick={() => done(true)}
        >
          {ask.action}
        </Button>
      </div>
    </Dialog>
  );
}
