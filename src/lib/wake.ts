/**
 * When to treat a return to the window as "the user woke the app up".
 *
 * A quick alt-tab should not redial every broker. Coming back after the window
 * was actually away, or after a long stretch with no input (a laptop sleep
 * often never delivers a blur), should.
 */

import type { ConnectionConfig } from "@/types/api";

/** Window was hidden or blurred at least this long. */
export const AWAY_BEFORE_REVIVE_MS = 60_000;

/** No pointer or key input for this long, even if the window stayed focused. */
export const IDLE_BEFORE_REVIVE_MS = 3 * 60_000;

/** Identity of an in-flight connect. Different keys run side by side. */
export function connectKey(
  profile: Pick<ConnectionConfig, "id" | "kind" | "host" | "port">,
): string {
  const id = profile.id.trim();
  if (id) return `id:${id}`;
  return `ep:${profile.kind}:${profile.host}:${profile.port}`;
}

export function shouldRevive(input: {
  hiddenForMs: number;
  idleForMs: number;
  awayMs?: number;
  idleMs?: number;
}): boolean {
  const away = input.awayMs ?? AWAY_BEFORE_REVIVE_MS;
  const idle = input.idleMs ?? IDLE_BEFORE_REVIVE_MS;
  return input.hiddenForMs >= away || input.idleForMs >= idle;
}

/**
 * Dev-only override so a wake can be exercised without waiting a minute.
 * `localStorage['cube-studio.reviveMs']` replaces both thresholds.
 */
export function reviveThresholds(): { away: number; idle: number } {
  if (import.meta.env.DEV) {
    try {
      const raw = localStorage.getItem("cube-studio.reviveMs");
      if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return { away: parsed, idle: parsed };
        }
      }
    } catch {
      // Locked-down storage: keep the real thresholds.
    }
  }
  return { away: AWAY_BEFORE_REVIVE_MS, idle: IDLE_BEFORE_REVIVE_MS };
}
