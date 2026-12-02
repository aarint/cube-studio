import { describe, expect, it } from "vitest";

import {
  AWAY_BEFORE_REVIVE_MS,
  IDLE_BEFORE_REVIVE_MS,
  connectKey,
  shouldRevive,
} from "@/lib/wake";

describe("connectKey", () => {
  it("keys a saved profile by id so two clicks share one in-flight slot", () => {
    expect(
      connectKey({ id: "abc", kind: "redis", host: "127.0.0.1", port: 6379 }),
    ).toBe("id:abc");
  });

  it("keys an unsaved profile by endpoint so it can still run beside others", () => {
    expect(
      connectKey({ id: "  ", kind: "kafka", host: "broker", port: 9092 }),
    ).toBe("ep:kafka:broker:9092");
  });
});

describe("shouldRevive", () => {
  it("ignores a short blur", () => {
    expect(
      shouldRevive({ hiddenForMs: AWAY_BEFORE_REVIVE_MS - 1, idleForMs: 0 }),
    ).toBe(false);
  });

  it("checks sessions after the window was away", () => {
    expect(
      shouldRevive({ hiddenForMs: AWAY_BEFORE_REVIVE_MS, idleForMs: 0 }),
    ).toBe(true);
  });

  it("checks sessions after a long idle even when blur never fired", () => {
    expect(
      shouldRevive({ hiddenForMs: 0, idleForMs: IDLE_BEFORE_REVIVE_MS }),
    ).toBe(true);
  });

  it("honours an explicit shorter window", () => {
    expect(
      shouldRevive({
        hiddenForMs: 200,
        idleForMs: 0,
        awayMs: 200,
        idleMs: 10_000,
      }),
    ).toBe(true);
  });
});
