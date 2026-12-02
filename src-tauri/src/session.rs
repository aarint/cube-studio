//! Live session registry.
//!
//! The frontend identifies a connection by a session id (not a profile id), so
//! the same profile can be opened more than once, and several profiles can be
//! opened at the same time. Nothing in the registry serialises connects.
//!
//! Sessions own their `Backend`. Closing a session awaits a clean shutdown so
//! sockets and consumer tasks go away. [`SessionRegistry::revive_all`] replaces
//! a dead backend in place, keeping the session id, so an open tab survives a
//! dropped connection.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, RwLock};

use crate::backend::{Backend, ConnectionInfo};
use crate::config::{BackendKind, ConnectionConfig};
use crate::error::{AppError, AppResult};

/// How long a liveness probe may take before the session is treated as dead.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// Bound on tearing down the socket we just replaced.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Metadata the UI needs to render a tab for a session.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionDescriptor {
    pub session_id: String,
    pub profile_id: Option<String>,
    pub name: String,
    pub kind: BackendKind,
    pub endpoints: Vec<String>,
    pub info: ConnectionInfo,
}

/// Outcome of checking one open session after the window wakes up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionHealth {
    /// The existing socket answered a probe.
    Healthy,
    /// The socket was dead and a new one was installed under the same session id.
    Revived,
    /// The socket was dead and reconnecting failed. The tab stays open.
    Failed,
}

/// One row of a wake-up pass, in session creation order.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionRevive {
    pub session_id: String,
    pub health: SessionHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub descriptor: SessionDescriptor,
}

/// Everything the registry keeps for one open connection.
struct Session {
    backend: Arc<dyn Backend>,
    config: ConnectionConfig,
    profile_id: Option<String>,
    /// Monotonic connection generation; used for ordering in the UI.
    generation: u64,
    /// Cached description. Listing sessions must not touch the network: a dead
    /// socket would stall the sidebar for the probe timeout.
    info: ConnectionInfo,
}

impl Session {
    fn descriptor(&self, session_id: &str) -> SessionDescriptor {
        SessionDescriptor {
            session_id: session_id.to_string(),
            profile_id: self.profile_id.clone(),
            name: self.config.display_name(),
            kind: self.config.kind,
            endpoints: endpoint_labels(&self.config),
            info: self.info.clone(),
        }
    }
}

fn endpoint_labels(config: &ConnectionConfig) -> Vec<String> {
    config
        .endpoints()
        .map(|eps| eps.iter().map(|endpoint| endpoint.authority()).collect())
        .unwrap_or_default()
}

type ConnectFuture = Pin<Box<dyn Future<Output = AppResult<Box<dyn Backend>>> + Send>>;
type Connector = Arc<dyn Fn(ConnectionConfig) -> ConnectFuture + Send + Sync>;

/// A single session's probe-and-maybe-reconnect, before it is installed.
enum ReviveStep {
    Healthy(String),
    Connected(String, Arc<dyn Backend>),
    Failed(String, AppError),
}

/// Thread-safe registry of open connections.
#[derive(Default)]
pub struct SessionRegistry {
    sessions: RwLock<HashMap<String, Session>>,
    counter: AtomicU64,
    /// One wake-up pass at a time. A second focus event waits rather than
    /// dialling the same dead session twice.
    revive: Mutex<()>,
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connect and register a new session.
    ///
    /// `profile_id` is stored so the UI can tell which saved profile a tab came
    /// from. It is not a uniqueness key: the same profile may be open twice.
    pub async fn open(
        &self,
        config: ConnectionConfig,
        profile_id: Option<String>,
    ) -> AppResult<SessionDescriptor> {
        let config = config.normalize()?;
        let backend = crate::backend::connect(&config).await?;
        let info = backend.info().await?;

        let session_id = uuid::Uuid::new_v4().to_string();
        let generation = self.counter.fetch_add(1, Ordering::Relaxed);
        let session = Session {
            backend: backend.into(),
            config,
            profile_id,
            generation,
            info,
        };
        let descriptor = session.descriptor(&session_id);
        self.sessions.write().await.insert(session_id, session);
        tracing::info!(
            kind = %descriptor.kind,
            session = %descriptor.session_id,
            generation,
            "session opened"
        );
        Ok(descriptor)
    }

    /// Get a handle to the session's backend.
    ///
    /// Returning the `Arc` rather than running a closure lets callers hold it
    /// across awaits without threading lifetimes through every command.
    pub async fn backend(&self, session_id: &str) -> AppResult<Arc<dyn Backend>> {
        let guard = self.sessions.read().await;
        guard
            .get(session_id)
            .map(|session| session.backend.clone())
            .ok_or_else(|| AppError::no_session(format!("session {session_id} is not open")))
    }

    pub async fn descriptor(&self, session_id: &str) -> AppResult<SessionDescriptor> {
        let guard = self.sessions.read().await;
        let session = guard
            .get(session_id)
            .ok_or_else(|| AppError::no_session(format!("session {session_id} is not open")))?;
        Ok(session.descriptor(session_id))
    }

    /// List all open sessions in creation order.
    pub async fn list(&self) -> Vec<SessionDescriptor> {
        let guard = self.sessions.read().await;
        let mut ordered: Vec<_> = guard.iter().collect();
        ordered.sort_by_key(|(_, session)| session.generation);
        ordered
            .into_iter()
            .map(|(id, session)| session.descriptor(id))
            .collect()
    }

    /// Probe every open session and replace the ones that do not answer.
    ///
    /// Probes run together, and so do the reconnects that follow, so one
    /// unreachable broker does not hold up the other tabs. A session the user
    /// closed while this was running is left alone.
    pub async fn revive_all(&self) -> Vec<SessionRevive> {
        let connect: Connector = Arc::new(|config| {
            Box::pin(async move { crate::backend::connect(&config).await })
        });
        self.revive_with(connect).await
    }

    async fn revive_with(&self, connect: Connector) -> Vec<SessionRevive> {
        let _guard = self.revive.lock().await;

        let mut snapshot: Vec<(String, u64, Arc<dyn Backend>, ConnectionConfig)> = {
            let guard = self.sessions.read().await;
            guard
                .iter()
                .map(|(id, session)| {
                    (
                        id.clone(),
                        session.generation,
                        session.backend.clone(),
                        session.config.clone(),
                    )
                })
                .collect()
        };
        snapshot.sort_by_key(|(_, generation, _, _)| *generation);

        let alive_flags = futures_util::future::join_all(snapshot.iter().map(|(_, _, backend, _)| {
            let backend = backend.clone();
            async move {
                matches!(
                    tokio::time::timeout(PROBE_TIMEOUT, backend.ping()).await,
                    Ok(Ok(()))
                )
            }
        }))
        .await;

        let steps = futures_util::future::join_all(
            snapshot
                .iter()
                .zip(alive_flags)
                .map(|((id, _, _, config), alive)| {
                    let id = id.clone();
                    let config = config.clone();
                    let connect = connect.clone();
                    async move {
                        if alive {
                            return ReviveStep::Healthy(id);
                        }
                        match connect(config).await {
                            Ok(backend) => ReviveStep::Connected(id, Arc::from(backend)),
                            Err(err) => ReviveStep::Failed(id, err),
                        }
                    }
                }),
        )
        .await;

        let mut reports = Vec::with_capacity(steps.len());
        for step in steps {
            match step {
                ReviveStep::Healthy(id) => {
                    let guard = self.sessions.read().await;
                    if let Some(session) = guard.get(&id) {
                        reports.push(SessionRevive {
                            session_id: id.clone(),
                            health: SessionHealth::Healthy,
                            message: None,
                            descriptor: session.descriptor(&id),
                        });
                    }
                }
                ReviveStep::Failed(id, err) => {
                    let guard = self.sessions.read().await;
                    if let Some(session) = guard.get(&id) {
                        tracing::warn!(session = %id, error = %err.message, "session revive failed");
                        reports.push(SessionRevive {
                            session_id: id.clone(),
                            health: SessionHealth::Failed,
                            message: Some(err.message.clone()),
                            descriptor: session.descriptor(&id),
                        });
                    }
                }
                ReviveStep::Connected(id, backend) => {
                    let fallback = {
                        let guard = self.sessions.read().await;
                        guard.get(&id).map(|session| session.info.clone())
                    };
                    let Some(fallback) = fallback else {
                        let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, backend.shutdown()).await;
                        continue;
                    };
                    let info = match backend.info().await {
                        Ok(info) => info,
                        Err(_) => fallback,
                    };
                    let replaced = {
                        let mut guard = self.sessions.write().await;
                        match guard.get_mut(&id) {
                            Some(session) => {
                                let previous =
                                    std::mem::replace(&mut session.backend, backend.clone());
                                session.info = info;
                                let descriptor = session.descriptor(&id);
                                Some((previous, descriptor))
                            }
                            None => None,
                        }
                    };
                    match replaced {
                        Some((previous, descriptor)) => {
                            let _ =
                                tokio::time::timeout(SHUTDOWN_TIMEOUT, previous.shutdown()).await;
                            tracing::info!(session = %id, "session revived");
                            reports.push(SessionRevive {
                                session_id: id,
                                health: SessionHealth::Revived,
                                message: None,
                                descriptor,
                            });
                        }
                        None => {
                            let _ =
                                tokio::time::timeout(SHUTDOWN_TIMEOUT, backend.shutdown()).await;
                        }
                    }
                }
            }
        }

        reports
    }

    /// Close a session, shutting its backend down first.
    pub async fn close(&self, session_id: &str) -> AppResult<()> {
        let removed = self.sessions.write().await.remove(session_id);
        match removed {
            Some(session) => {
                session.backend.shutdown().await;
                tracing::info!(session = %session_id, "session closed");
                Ok(())
            }
            None => Ok(()),
        }
    }

    /// Close every session (used on app shutdown).
    pub async fn close_all(&self) {
        let sessions = {
            let mut guard = self.sessions.write().await;
            std::mem::take(&mut *guard)
        };
        for (_, session) in sessions {
            session.backend.shutdown().await;
        }
    }

    pub async fn is_open(&self, session_id: &str) -> bool {
        self.sessions.read().await.contains_key(session_id)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use async_trait::async_trait;

    use super::*;
    use crate::backend::{Backend, ConnectionInfo};
    use crate::config::ConnectionConfig;
    use crate::error::AppError;
    use crate::model::{Entry, EntryPage, MutationResult, WriteOptions};

    struct Fake {
        config: ConnectionConfig,
        alive: AtomicBool,
        pings: AtomicUsize,
    }

    impl Fake {
        fn new(config: ConnectionConfig, alive: bool) -> Arc<Self> {
            Arc::new(Self {
                config,
                alive: AtomicBool::new(alive),
                pings: AtomicUsize::new(0),
            })
        }
    }

    #[async_trait]
    impl Backend for Fake {
        async fn ping(&self) -> AppResult<()> {
            self.pings.fetch_add(1, Ordering::SeqCst);
            if self.alive.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err(AppError::network("connection reset"))
            }
        }

        async fn info(&self) -> AppResult<ConnectionInfo> {
            Ok(ConnectionInfo {
                kind: self.config.kind,
                server_version: Some("test".into()),
                capabilities: crate::model::Capabilities::for_kind(self.config.kind),
                default_container: None,
            })
        }

        async fn containers(&self) -> AppResult<Vec<crate::model::Container>> {
            Ok(Vec::new())
        }

        async fn entries(
            &self,
            _container: &str,
            _cursor: Option<&str>,
            _limit: usize,
            _search: Option<&str>,
        ) -> AppResult<EntryPage> {
            Ok(EntryPage {
                entries: Vec::new(),
                next_cursor: None,
                total: None,
            })
        }

        async fn read_entry(&self, _container: &str, _entry: &str) -> AppResult<Entry> {
            Err(AppError::unsupported("test backend"))
        }

        async fn write_entry(
            &self,
            _container: &str,
            _entry: &str,
            _payload: &[u8],
            _options: &WriteOptions,
        ) -> AppResult<MutationResult> {
            Err(AppError::unsupported("test backend"))
        }

        async fn delete_entry(
            &self,
            _container: &str,
            _entries: &[String],
        ) -> AppResult<MutationResult> {
            Err(AppError::unsupported("test backend"))
        }

        fn config(&self) -> &ConnectionConfig {
            &self.config
        }
    }

    fn sample_config(name: &str) -> ConnectionConfig {
        ConnectionConfig {
            id: format!("profile-{name}"),
            name: name.into(),
            host: "127.0.0.1".into(),
            ..ConnectionConfig::default()
        }
    }

    async fn insert(registry: &SessionRegistry, id: &str, alive: bool) -> Arc<Fake> {
        let config = sample_config(id);
        let fake = Fake::new(config.clone(), alive);
        let info = fake.info().await.expect("info");
        registry.sessions.write().await.insert(
            id.to_string(),
            Session {
                backend: fake.clone(),
                config,
                profile_id: Some(format!("profile-{id}")),
                generation: registry.counter.fetch_add(1, Ordering::Relaxed),
                info,
            },
        );
        fake
    }

    fn connector(
        dials: &Arc<AtomicUsize>,
        inflight: &Arc<AtomicUsize>,
        peak: &Arc<AtomicUsize>,
        succeed: bool,
    ) -> Connector {
        let dials = dials.clone();
        let inflight = inflight.clone();
        let peak = peak.clone();
        Arc::new(move |config| {
            let dials = dials.clone();
            let inflight = inflight.clone();
            let peak = peak.clone();
            Box::pin(async move {
                dials.fetch_add(1, Ordering::SeqCst);
                let now = inflight.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(40)).await;
                inflight.fetch_sub(1, Ordering::SeqCst);
                if succeed {
                    Ok(Box::new(Fake {
                        config,
                        alive: AtomicBool::new(true),
                        pings: AtomicUsize::new(0),
                    }) as Box<dyn Backend>)
                } else {
                    Err(AppError::network("connection refused"))
                }
            })
        })
    }

    #[tokio::test]
    async fn healthy_sessions_are_not_redialled() {
        let registry = SessionRegistry::new();
        let fake = insert(&registry, "alive", true).await;
        let dials = Arc::new(AtomicUsize::new(0));
        let reports = registry
            .revive_with(connector(
                &dials,
                &Arc::new(AtomicUsize::new(0)),
                &Arc::new(AtomicUsize::new(0)),
                true,
            ))
            .await;

        assert_eq!(dials.load(Ordering::SeqCst), 0);
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].health, SessionHealth::Healthy);
        assert_eq!(
            reports[0].descriptor.profile_id.as_deref(),
            Some("profile-alive")
        );
        assert_eq!(fake.pings.load(Ordering::SeqCst), 1);
        assert_eq!(
            registry.list().await[0].profile_id.as_deref(),
            Some("profile-alive")
        );
    }

    #[tokio::test]
    async fn dead_sessions_reconnect_together_and_keep_their_id() {
        let registry = SessionRegistry::new();
        insert(&registry, "one", false).await;
        insert(&registry, "two", false).await;
        let dials = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let reports = registry
            .revive_with(connector(
                &dials,
                &Arc::new(AtomicUsize::new(0)),
                &peak,
                true,
            ))
            .await;

        assert_eq!(dials.load(Ordering::SeqCst), 2);
        assert!(
            peak.load(Ordering::SeqCst) >= 2,
            "reconnects for open tabs should overlap"
        );
        assert_eq!(reports.len(), 2);
        assert!(reports.iter().all(|report| report.health == SessionHealth::Revived));
        assert_eq!(reports[0].session_id, "one");
        assert_eq!(reports[1].session_id, "two");

        registry.backend("one").await.expect("one").ping().await.expect("revived ping");
        assert!(registry.is_open("two").await);
    }

    #[tokio::test]
    async fn a_failed_reconnect_leaves_the_tab_open() {
        let registry = SessionRegistry::new();
        insert(&registry, "dead", false).await;
        let reports = registry
            .revive_with(connector(
                &Arc::new(AtomicUsize::new(0)),
                &Arc::new(AtomicUsize::new(0)),
                &Arc::new(AtomicUsize::new(0)),
                false,
            ))
            .await;

        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].health, SessionHealth::Failed);
        assert_eq!(
            reports[0].message.as_deref(),
            Some("connection refused")
        );
        assert!(registry.is_open("dead").await);
        let err = registry.backend("dead").await.expect("kept").ping().await;
        assert!(err.is_err());
    }

    #[tokio::test]
    async fn a_session_closed_during_reconnect_is_not_resurrected() {
        let registry = Arc::new(SessionRegistry::new());
        insert(&registry, "gone", false).await;
        let dials = Arc::new(AtomicUsize::new(0));
        let during = registry.clone();
        let dials_for_connect = dials.clone();
        let connect: Connector = Arc::new(move |config| {
            let dials_for_connect = dials_for_connect.clone();
            let during = during.clone();
            Box::pin(async move {
                dials_for_connect.fetch_add(1, Ordering::SeqCst);
                during.close("gone").await.expect("close");
                Ok(Box::new(Fake {
                    config,
                    alive: AtomicBool::new(true),
                    pings: AtomicUsize::new(0),
                }) as Box<dyn Backend>)
            })
        });

        let reports = registry.revive_with(connect).await;
        assert!(reports.is_empty());
        assert!(!registry.is_open("gone").await);
        assert_eq!(dials.load(Ordering::SeqCst), 1);
    }
}
