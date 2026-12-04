import { useState } from "react";

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => equal(value, b[i]))
    );
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) && equal(Reflect.get(a, key), Reflect.get(b, key)),
    )
  );
}

function reuse<T extends { key: string }>(previous: T[], items: T[]) {
  const byKey = new Map(previous.map((item) => [item.key, item]));
  return items.map((item) => {
    const old = byKey.get(item.key);
    return old && equal(old, item) ? old : item;
  });
}

export function useStable<T extends { key: string }>(items: T[]) {
  const [cache, setCache] = useState({ source: items, stable: items });
  if (cache.source === items) return cache.stable;
  const stable = reuse(cache.stable, items);
  setCache({ source: items, stable });
  return stable;
}
