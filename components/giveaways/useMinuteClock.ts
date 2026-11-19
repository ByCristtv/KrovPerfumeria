"use client";

import { useSyncExternalStore } from "react";

/**
 * The current time, bucketed to 30 s, as an external store.
 *
 * Server render and hydration see `null` (so markup always matches the server
 * HTML); right after hydration the real clock takes over and re-renders every
 * 30 s. Lets an ISR page stop presenting an ended giveaway as active without a
 * revalidation, a cron, or setState inside an effect.
 */
const BUCKET_MS = 30_000;

function subscribe(onChange: () => void) {
  const timer = window.setInterval(onChange, BUCKET_MS);
  return () => window.clearInterval(timer);
}
const getSnapshot = () => Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
const getServerSnapshot = () => null;

export function useMinuteClock(): number | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
