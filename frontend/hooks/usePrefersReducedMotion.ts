"use client";

import { useSyncExternalStore } from "react";

const QUERY = "(prefers-reduced-motion: reduce)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

const getSnapshot = () => window.matchMedia(QUERY).matches;
const getServerSnapshot = () => false;

/**
 * Motion's `useReducedMotion`, except the first render agrees with the server.
 *
 * Motion reads the media query synchronously, so under reduced motion the very
 * first client render already says "reduce" while the HTML it is hydrating was
 * rendered saying "don't know". Most callers only feed that into an animation
 * prop and nothing visible changes. The ones that seed state from it do not:
 * the measured band rendered "0" on the server and "671" on the client, and
 * the flow map lit a different step, so React threw away the whole document
 * and rendered it again on the client (minified errors #418 and #423 in the
 * console, on every visit with reduced motion on).
 *
 * The server snapshot is "no", hydration matches, and React re-renders with
 * the real answer right after. Components that seed state from this must
 * react to it flipping, not only read it at mount.
 */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
