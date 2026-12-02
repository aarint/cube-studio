import { useCallback, useEffect, useRef, useState } from "react";

import { ConnectionDialog, emptyConfig } from "@/components/ConnectionDialog";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { LanguagePicker } from "@/components/LanguagePicker";
import {
  BackendGlyph,
  IconClose,
  IconPlus,
  IconRefresh,
} from "@/components/icons";
import { useToast } from "@/components/Toast";
import { Welcome } from "@/components/Welcome";
import { Workspace } from "@/components/Workspace";
import { useI18n } from "@/i18n/I18nProvider";
import * as ipc from "@/lib/ipc";
import { useWakeRevive } from "@/lib/useWakeRevive";
import { connectKey } from "@/lib/wake";
import { BACKEND_LABELS } from "@/lib/format";
import type {
  AppMetadata,
  ConnectionConfig,
  SessionDescriptor,
} from "@/types/api";

/**
 * Application shell.
 *
 * Owns the list of open sessions and which one is showing. A session is a live
 * backend connection, so closing one disconnects rather than just hiding it.
 * Several saved profiles can be opened at the same time: each connect runs on
 * its own, and only that profile's row shows a pending state.
 */
export function App() {
  const toast = useToast();
  const { t, tn } = useI18n();
  const [metadata, setMetadata] = useState<AppMetadata | null>(null);
  const [sessions, setSessions] = useState<SessionDescriptor[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<ConnectionConfig[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(true);
  const [connectingIds, setConnectingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [brokenIds, setBrokenIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [epochs, setEpochs] = useState<Record<string, number>>({});
  const [checking, setChecking] = useState(false);

  const connectingRef = useRef(new Set<string>());
  const listGen = useRef(0);
  const revivingRef = useRef(false);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const active =
    sessions.find((session) => session.session_id === activeId) ?? null;

  useEffect(() => {
    void (async () => {
      try {
        setMetadata(await ipc.appMetadata());
      } catch (error) {
        setBootError(
          error instanceof ipc.IpcError ? error.message : String(error),
        );
      }
    })();
  }, []);

  const refreshProfiles = useCallback(async () => {
    try {
      setProfiles(await ipc.listProfiles());
    } catch (error) {
      toast.error(
        t("welcome.loadFailed"),
        error instanceof ipc.IpcError ? error.message : String(error),
      );
    } finally {
      setProfilesLoading(false);
    }
  }, [t, toast]);

  const applySessionList = useCallback((list: SessionDescriptor[]) => {
    setSessions(list);
    setActiveId((current) => {
      if (current && list.some((session) => session.session_id === current)) {
        return current;
      }
      return list[0]?.session_id ?? null;
    });
  }, []);

  const refreshSessions = useCallback(async () => {
    // A connect or close that lands while this request is in flight bumps
    // `listGen`. Retry so a stale snapshot cannot drop a tab that just opened
    // or resurrect one that just closed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const seen = listGen.current;
      try {
        const list = await ipc.listSessions();
        if (seen !== listGen.current) continue;
        applySessionList(list);
        return list;
      } catch {
        return [];
      }
    }
    try {
      const list = await ipc.listSessions();
      setSessions((current) => {
        const byId = new Map(list.map((session) => [session.session_id, session]));
        for (const session of current) {
          if (!byId.has(session.session_id)) byId.set(session.session_id, session);
        }
        return [...byId.values()];
      });
      return list;
    } catch {
      return [];
    }
  }, [applySessionList]);

  useEffect(() => {
    void refreshSessions();
    void refreshProfiles();
  }, [refreshProfiles, refreshSessions]);

  const connectProfile = useCallback(
    async (profile: ConnectionConfig) => {
      const key = connectKey(profile);
      if (connectingRef.current.has(key)) return;
      connectingRef.current.add(key);
      setConnectingIds(new Set(connectingRef.current));
      try {
        const session = await ipc.connect(profile);
        listGen.current += 1;
        setSessions((current) =>
          current.some((item) => item.session_id === session.session_id)
            ? current
            : [...current, session],
        );
        setActiveId((current) => current ?? session.session_id);
        setBrokenIds((current) => {
          if (!current.has(session.session_id)) return current;
          const next = new Set(current);
          next.delete(session.session_id);
          return next;
        });
        toast.success(t("toast.connected"), session.name);
      } catch (error) {
        toast.error(
          t("welcome.connectFailed"),
          error instanceof ipc.IpcError ? error.message : String(error),
        );
      } finally {
        connectingRef.current.delete(key);
        setConnectingIds(new Set(connectingRef.current));
      }
    },
    [t, toast],
  );

  const reviveOpenSessions = useCallback(async () => {
    if (revivingRef.current || sessionsRef.current.length === 0) return;
    revivingRef.current = true;
    setChecking(true);
    try {
      const reports = await ipc.reviveSessions();
      setSessions((current) =>
        current.map((session) => {
          const report = reports.find(
            (item) => item.session_id === session.session_id,
          );
          return report ? report.descriptor : session;
        }),
      );
      setBrokenIds(
        new Set(
          reports
            .filter((report) => report.health === "failed")
            .map((report) => report.session_id),
        ),
      );
      setEpochs((current) => {
        let changed = false;
        const next = { ...current };
        for (const report of reports) {
          if (report.health !== "revived") continue;
          next[report.session_id] = (next[report.session_id] ?? 0) + 1;
          changed = true;
        }
        return changed ? next : current;
      });
      for (const report of reports) {
        if (report.health === "revived") {
          toast.success(t("toast.revived"), report.descriptor.name);
        } else if (report.health === "failed") {
          toast.error(
            t("toast.reviveFailed", { name: report.descriptor.name }),
            report.message ?? "",
          );
        }
      }
    } catch (error) {
      toast.error(
        t("error.internal"),
        error instanceof ipc.IpcError ? error.message : String(error),
      );
    } finally {
      revivingRef.current = false;
      setChecking(false);
    }
  }, [t, toast]);

  useWakeRevive(() => {
    void reviveOpenSessions();
  });

  const closeSession = async (sessionId: string) => {
    const session = sessions.find((item) => item.session_id === sessionId);
    const remaining = sessions.filter((item) => item.session_id !== sessionId);
    listGen.current += 1;
    setSessions(remaining);
    setActiveId((current) =>
      current === sessionId ? (remaining[0]?.session_id ?? null) : current,
    );
    setBrokenIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
    try {
      await ipc.disconnect(sessionId);
      toast.info(t("toast.disconnected"), session?.name ?? "");
    } catch (error) {
      toast.error(
        t("toast.disconnectFailed"),
        error instanceof ipc.IpcError ? error.message : String(error),
      );
    }
  };

  const epoch = active ? (epochs[active.session_id] ?? 0) : 0;

  return (
    <div className="shell">
      <aside className="rail" aria-label="Connections">
        <div className="rail__header">
          <div className="rail__brand">
            <span className="rail__brand-mark" aria-hidden="true">
              ◆
            </span>
            {t("app.name")}
          </div>
          <span className="rail__version">
            {metadata ? `v${metadata.version}` : ""}
          </span>
        </div>

        <div className="rail__list">
          {sessions.length === 0 ? (
            <p
              className="field__hint"
              style={{ padding: "var(--space-3) var(--space-2)" }}
            >
              {t("rail.noSessions")}
            </p>
          ) : (
            <>
              <div className="rail__section-label">{t("rail.open")}</div>
              {sessions.map((session) => (
                <div
                  key={session.session_id}
                  className={`rail-item ${
                    session.session_id === activeId ? "rail-item--active" : ""
                  } ${brokenIds.has(session.session_id) ? "rail-item--offline" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => setActiveId(session.session_id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setActiveId(session.session_id);
                    }
                  }}
                  aria-current={session.session_id === activeId}
                >
                  <span className="rail-item__glyph">
                    <BackendGlyph kind={session.kind} size={14} />
                  </span>
                  <span className="rail-item__body">
                    <span className="rail-item__name" title={session.name}>
                      {session.name}
                    </span>
                    <span className="rail-item__meta">
                      {brokenIds.has(session.session_id)
                        ? t("rail.offline")
                        : `${
                            session.info.server_version
                              ? `${session.info.server_version} · `
                              : ""
                          }${session.endpoints[0] ?? ""}`}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="rail-item__close"
                    aria-label={t("rail.closeConnection", { name: session.name })}
                    onClick={(event) => {
                      event.stopPropagation();
                      void closeSession(session.session_id);
                    }}
                  >
                    <IconClose size={11} />
                  </button>
                </div>
              ))}
              {profiles.length > 0 ? (
                <>
                  <div className="rail__section-label">{t("rail.saved")}</div>
                  {profiles.map((profile) => {
                    const pending = connectingIds.has(connectKey(profile));
                    const label = profile.name || profile.host;
                    return (
                      <div
                        key={profile.id || connectKey(profile)}
                        className={`rail-item ${pending ? "rail-item--pending" : ""}`}
                        role="button"
                        tabIndex={0}
                        aria-busy={pending}
                        aria-label={t("rail.openSaved", { name: label })}
                        onClick={() => {
                          if (!pending) void connectProfile(profile);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            if (!pending) void connectProfile(profile);
                          }
                        }}
                      >
                        <span className="rail-item__glyph">
                          <BackendGlyph kind={profile.kind} size={14} />
                        </span>
                        <span className="rail-item__body">
                          <span className="rail-item__name" title={label}>
                            {label}
                          </span>
                          <span className="rail-item__meta">
                            {pending
                              ? t("rail.connecting")
                              : `${profile.host}:${profile.port}`}
                          </span>
                        </span>
                      </div>
                    );
                  })}
                </>
              ) : null}
            </>
          )}
        </div>

        <div className="rail__footer">
          <LanguagePicker />
          <button
            type="button"
            className="btn btn--primary"
            style={{ width: "100%" }}
            onClick={() => setDialogOpen(true)}
          >
            <IconPlus size={13} />
            {t("rail.newConnection")}
          </button>
        </div>
      </aside>

      <main className="workspace">
        {bootError ? (
          <div className="empty-state" style={{ height: "100%" }}>
            <div className="empty-state__title">{t("error.internal")}</div>
            <p className="empty-state__body">{bootError}</p>
            <button
              type="button"
              className="btn"
              onClick={() => window.location.reload()}
            >
              <IconRefresh size={13} />
              {t("stats.refresh")}
            </button>
          </div>
        ) : active ? (
          <>
            <header className="workspace__header">
              <div className="workspace__title">
                <span className="workspace__name">{active.name}</span>
                <span className="tag">
                  {BACKEND_LABELS[active.kind] ?? active.kind}
                </span>
              </div>
              <span className="workspace__endpoint">
                {active.endpoints.join(" → ")}
              </span>
              <div className="workspace__actions">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void refreshSessions()}
                >
                  <IconRefresh size={12} />
                  {t("rail.refresh")}
                </button>
              </div>
            </header>
            <div className="workspace__body">
              {/* Keyed by session and revive epoch: switching connections or
                  replacing a dead socket resets the boundary, and a failure in
                  one session cannot blank another. */}
              <ErrorBoundary
                key={`${active.session_id}:${epoch}`}
                label={active.name}
                onRetry={() => void refreshSessions()}
              >
                <Workspace session={active} />
              </ErrorBoundary>
            </div>
          </>
        ) : (
          <div className="workspace__body">
            <ErrorBoundary onRetry={() => window.location.reload()}>
              <Welcome
                metadata={metadata}
                profiles={profiles}
                profilesLoading={profilesLoading}
                connectingIds={connectingIds}
                onConnect={(profile) => void connectProfile(profile)}
                onProfilesChanged={() => void refreshProfiles()}
                onSessionsChanged={() => void refreshSessions()}
              />
            </ErrorBoundary>
          </div>
        )}

        <footer className="statusbar">
          <span className="statusbar__item">
            <span
              className={`statusbar__dot ${
                active || checking ? "" : "statusbar__dot--idle"
              }`}
            />
            {checking
              ? t("status.checking")
              : active
                ? t("status.connected")
                : t("status.idle")}
          </span>
          {active ? (
            <span className="statusbar__item">{active.endpoints[0] ?? ""}</span>
          ) : null}
          <span className="statusbar__spacer" />
          <span className="statusbar__item">
            {tn("rail.sessions", sessions.length)}
          </span>
          {metadata ? (
            <span className="statusbar__item">{metadata.platform}</span>
          ) : null}
        </footer>
      </main>

      <ConnectionDialog
        open={dialogOpen}
        initial={emptyConfig()}
        metadata={metadata}
        onClose={() => {
          setDialogOpen(false);
          void refreshProfiles();
        }}
        onConnected={() => {
          void refreshSessions();
          void refreshProfiles();
        }}
      />
    </div>
  );
}
