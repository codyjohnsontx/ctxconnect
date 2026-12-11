import { useSyncExternalStore } from "react";

function subscribeToNothing() {
  return () => {};
}

/**
 * False on the server and while React hydrates what the server sent, true for
 * anything rendered afterwards. What a component renders before this turns
 * true has to be what the server would render, so a browser-only answer - the
 * visitor's reduced-motion setting, an entrance Motion writes into the HTML as
 * an inline style - waits for it.
 */
export function useHydrated() {
  return useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
}
