import { Cron } from "croner";
import type { TimeWindow } from "@neo/client";

const DAY_MINUTES = 24 * 60;

export function isTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

export function formatTime(at: number, timezone: string) {
  return `${new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at)} (${timezone})`;
}

export function zonedToUtc(
  wall: { y: number; mo: number; d: number; h: number; mi: number; s: number },
  timezone: string,
) {
  const utc = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s);
  let guess = utc;
  for (let i = 0; i < 2; i++) guess = utc - offsetAt(guess, timezone);
  return guess;
}

function offsetAt(at: number, timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(at / 1000) * 1000;
}

function minutesOfDay(at: number, timezone: string) {
  const [h, m] = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(at)
    .split(":")
    .map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

function toMinutes(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function inWindow(window: TimeWindow, at: number, timezone: string) {
  const now = minutesOfDay(at, timezone);
  const start = toMinutes(window.start);
  const end = toMinutes(window.end);
  if (start === end) return true;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

export function intoWindow(at: number, window: TimeWindow, timezone: string) {
  if (inWindow(window, at, timezone)) return at;
  const wait =
    (toMinutes(window.start) - minutesOfDay(at, timezone) + DAY_MINUTES) %
    DAY_MINUTES;
  const moved = Math.floor(at / 60_000) * 60_000 + wait * 60_000;
  for (let t = moved - 60 * 60_000, i = 0; i < 180; i++, t += 60_000)
    if (t >= at && inWindow(window, t, timezone)) return t;
  return moved;
}

export function cronNext(expr: string, timezone: string, after: number) {
  const next = new Cron(expr, {
    timezone,
    paused: true,
    legacyMode: false,
  }).nextRun(new Date(after));
  return next ? next.getTime() : null;
}

export function cronNextInWindow(
  expr: string,
  timezone: string,
  after: number,
  window: TimeWindow | null,
) {
  let at = cronNext(expr, timezone, after);
  if (!window) return at;
  for (let i = 0; at !== null && i < 2000; i++) {
    if (inWindow(window, at, timezone)) return at;
    at = cronNext(expr, timezone, at);
  }
  return null;
}
