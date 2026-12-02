import { useEffect, useRef } from "react";

import { reviveThresholds, shouldRevive } from "@/lib/wake";

/**
 * Call `onWake` when the window becomes active again after sitting idle.
 *
 * Listens to the browser focus and visibility events, and to the Tauri window
 * focus event when the page is hosted in the desktop shell. A laptop sleep
 * often skips blur, so the next input after a long quiet stretch counts too.
 */
export function useWakeRevive(onWake: () => void): void {
  const onWakeRef = useRef(onWake);
  onWakeRef.current = onWake;

  useEffect(() => {
    let lastInput = Date.now();
    let hiddenAt: number | null = null;
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const markHidden = () => {
      if (hiddenAt == null) hiddenAt = Date.now();
    };

    const consider = (kind: "shown" | "input") => {
      const now = Date.now();
      const hiddenFor = hiddenAt == null ? 0 : now - hiddenAt;
      const idleFor = now - lastInput;
      if (kind === "shown") hiddenAt = null;
      const { away, idle } = reviveThresholds();
      const due =
        kind === "shown"
          ? shouldRevive({
              hiddenForMs: hiddenFor,
              idleForMs: idleFor,
              awayMs: away,
              idleMs: idle,
            })
          : idleFor >= idle;
      lastInput = now;
      if (due) onWakeRef.current();
    };

    const onFocus = () => consider("shown");
    const onBlur = () => markHidden();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") markHidden();
      else consider("shown");
    };
    const onInput = () => consider("input");

    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onInput, true);
    window.addEventListener("keydown", onInput, true);

    void (async () => {
      if (!("__TAURI_INTERNALS__" in window)) return;
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      if (cancelled) return;
      const stop = await getCurrentWindow().onFocusChanged(({ payload }) => {
        if (payload) onFocus();
        else onBlur();
      });
      if (cancelled) stop();
      else unlisten = stop;
    })();

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onInput, true);
      window.removeEventListener("keydown", onInput, true);
      unlisten?.();
    };
  }, []);
}
