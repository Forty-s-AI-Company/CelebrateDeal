"use client";

import { useSyncExternalStore } from "react";

const subscribeNever = () => () => {};

/**
 * False in the server HTML and in the first (hydrating) render, true once the
 * page can run its own handlers. Both snapshots are known to React, so the
 * switch never causes a hydration mismatch.
 *
 * Use it to keep a submit button that must ask first disabled until then: a
 * server-action form already posts natively before hydration, so an early
 * click would skip the confirmation and carry out the action at once.
 */
export function useHydrated() {
  return useSyncExternalStore(subscribeNever, () => true, () => false);
}
