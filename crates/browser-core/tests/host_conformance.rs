//! Deterministic, synthetic asynchronous-host conformance suite (ADR-026, #37).
//!
//! Models a host adapter that owns `(generation, attempt_id)` load-attempt
//! correlation over a pure `Workspace`, verifying overlapping loads,
//! cancellation, delayed/duplicate callbacks, history traversal (success and
//! failure), close/reopen, and post-restore reconciliation without clocks,
//! randomness, or real networking.

use std::collections::BTreeMap;

use browser_core::{
    ContainerEvent, ContainerNoOpReason, NoOpReason, TabEffect, TabEvent, TabPhase, Workspace,
    WorkspaceEvent,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AttemptKind {
    /// Core entered `TabPhase::Loading` (`Navigate` or `Reload`) and expects
    /// `Commit`, `Fail`, or `Stop`.
    Pending,
    /// Core moved history cursor (`Back`/`Forward`) or restored an `Active`
    /// tab; core remains `Active` and must not receive `Commit` or `Fail`.
    NonPending,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct AttemptToken {
    generation: u64,
    attempt_id: u64,
    window_id: u64,
    tab_id: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ActiveAttempt {
    token: AttemptToken,
    kind: AttemptKind,
    url: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum EngineCallback {
    Commit(AttemptToken),
    Fail(AttemptToken),
    Title(AttemptToken, String),
    Favicon(AttemptToken, String),
}

/// Deterministic synthetic host adapter implementing ADR-026 correlation.
struct SyntheticAsyncHost {
    workspace: Workspace,
    generation: u64,
    next_attempt_id: u64,
    /// Currently active load attempt (pending or history/restore) per tab.
    active_loads: BTreeMap<(u64, u64), ActiveAttempt>,
    /// Currently committed document token per tab (for post-commit metadata).
    committed_docs: BTreeMap<(u64, u64), AttemptToken>,
    /// Recorded cancelled tokens (simulating engine cancellation requests).
    cancelled_tokens: Vec<AttemptToken>,
    /// Count of stale/duplicate callbacks dropped by the host correlation layer.
    dropped_callbacks: usize,
}

impl SyntheticAsyncHost {
    fn new() -> Self {
        Self {
            workspace: Workspace::new(),
            generation: 1,
            next_attempt_id: 1,
            active_loads: BTreeMap::new(),
            committed_docs: BTreeMap::new(),
            cancelled_tokens: Vec::new(),
            dropped_callbacks: 0,
        }
    }

    fn alloc_token(&mut self, window_id: u64, tab_id: u64) -> AttemptToken {
        let token = AttemptToken {
            generation: self.generation,
            attempt_id: self.next_attempt_id,
            window_id,
            tab_id,
        };
        self.next_attempt_id += 1;
        token
    }

    fn cancel_active_load(&mut self, window_id: u64, tab_id: u64) {
        if let Some(previous) = self.active_loads.remove(&(window_id, tab_id)) {
            self.cancelled_tokens.push(previous.token);
        }
    }

    fn new_window(&mut self) -> u64 {
        let outcome = self.workspace.handle(WorkspaceEvent::NewWindow);
        outcome.view.active_window_id.expect("new window active")
    }

    fn new_tab(&mut self, window_id: u64, initial: Option<&str>) -> (u64, Option<AttemptToken>) {
        let outcome = self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::NewTab(initial.map(str::to_owned)),
        ));
        let tab_id = outcome
            .view
            .windows
            .iter()
            .find(|w| w.id == window_id)
            .and_then(|w| w.container.active_id)
            .expect("new tab active");
        let token = match outcome.effect {
            TabEffect::StartLoad(url) => {
                let token = self.alloc_token(window_id, tab_id);
                self.active_loads.insert(
                    (window_id, tab_id),
                    ActiveAttempt {
                        token,
                        kind: AttemptKind::Pending,
                        url,
                    },
                );
                Some(token)
            }
            TabEffect::None => None,
        };
        (tab_id, token)
    }

    fn navigate(&mut self, window_id: u64, tab_id: u64, url: &str) -> AttemptToken {
        let outcome = self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::Tab(tab_id, TabEvent::Navigate(url.to_owned())),
        ));
        let TabEffect::StartLoad(target_url) = outcome.effect else {
            panic!("navigate must emit StartLoad");
        };
        self.cancel_active_load(window_id, tab_id);
        let token = self.alloc_token(window_id, tab_id);
        self.active_loads.insert(
            (window_id, tab_id),
            ActiveAttempt {
                token,
                kind: AttemptKind::Pending,
                url: target_url,
            },
        );
        token
    }

    fn reload(&mut self, window_id: u64, tab_id: u64) -> Option<AttemptToken> {
        let outcome = self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::Tab(tab_id, TabEvent::Reload),
        ));
        match outcome.effect {
            TabEffect::StartLoad(url) => {
                self.cancel_active_load(window_id, tab_id);
                let token = self.alloc_token(window_id, tab_id);
                self.active_loads.insert(
                    (window_id, tab_id),
                    ActiveAttempt {
                        token,
                        kind: AttemptKind::Pending,
                        url,
                    },
                );
                Some(token)
            }
            TabEffect::None => None,
        }
    }

    fn back(&mut self, window_id: u64, tab_id: u64) -> Option<AttemptToken> {
        let outcome = self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::Tab(tab_id, TabEvent::Back),
        ));
        match outcome.effect {
            TabEffect::StartLoad(url) => {
                self.cancel_active_load(window_id, tab_id);
                let token = self.alloc_token(window_id, tab_id);
                self.active_loads.insert(
                    (window_id, tab_id),
                    ActiveAttempt {
                        token,
                        kind: AttemptKind::NonPending,
                        url,
                    },
                );
                self.committed_docs.insert((window_id, tab_id), token);
                Some(token)
            }
            TabEffect::None => None,
        }
    }

    fn forward(&mut self, window_id: u64, tab_id: u64) -> Option<AttemptToken> {
        let outcome = self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::Tab(tab_id, TabEvent::Forward),
        ));
        match outcome.effect {
            TabEffect::StartLoad(url) => {
                self.cancel_active_load(window_id, tab_id);
                let token = self.alloc_token(window_id, tab_id);
                self.active_loads.insert(
                    (window_id, tab_id),
                    ActiveAttempt {
                        token,
                        kind: AttemptKind::NonPending,
                        url,
                    },
                );
                self.committed_docs.insert((window_id, tab_id), token);
                Some(token)
            }
            TabEffect::None => None,
        }
    }

    fn stop(&mut self, window_id: u64, tab_id: u64) {
        self.cancel_active_load(window_id, tab_id);
        self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::Tab(tab_id, TabEvent::Stop),
        ));
    }

    fn close_tab(&mut self, window_id: u64, tab_id: u64) {
        self.cancel_active_load(window_id, tab_id);
        self.committed_docs.remove(&(window_id, tab_id));
        self.workspace.handle(WorkspaceEvent::Container(
            window_id,
            ContainerEvent::CloseTab(tab_id),
        ));
    }

    /// Delivers a synthetic asynchronous engine callback through ADR-026
    /// correlation filtering. Returns `true` if accepted by the host, `false`
    /// if dropped as stale/superseded/duplicate.
    fn deliver(&mut self, callback: EngineCallback) -> bool {
        match callback {
            EngineCallback::Commit(token) => {
                let key = (token.window_id, token.tab_id);
                let matches = self
                    .active_loads
                    .get(&key)
                    .is_some_and(|a| a.token == token);
                if !matches {
                    self.dropped_callbacks += 1;
                    return false;
                }
                let attempt = self.active_loads.remove(&key).expect("matched above");
                if attempt.kind == AttemptKind::Pending {
                    let outcome = self.workspace.handle(WorkspaceEvent::Container(
                        token.window_id,
                        ContainerEvent::Tab(token.tab_id, TabEvent::Commit),
                    ));
                    assert!(outcome.noop.is_none());
                    assert!(outcome.container_outcome.as_ref().unwrap().noop.is_none());
                    assert!(outcome
                        .container_outcome
                        .as_ref()
                        .unwrap()
                        .tab_outcome
                        .as_ref()
                        .unwrap()
                        .noop
                        .is_none());
                    self.committed_docs.insert(key, token);
                }
                // For NonPending (history traversal / restore), completion does
                // not emit `Commit` because the core is already `Active`.
                true
            }
            EngineCallback::Fail(token) => {
                let key = (token.window_id, token.tab_id);
                let matches = self
                    .active_loads
                    .get(&key)
                    .is_some_and(|a| a.token == token);
                if !matches {
                    self.dropped_callbacks += 1;
                    return false;
                }
                let attempt = self.active_loads.remove(&key).expect("matched above");
                if attempt.kind == AttemptKind::Pending {
                    let outcome = self.workspace.handle(WorkspaceEvent::Container(
                        token.window_id,
                        ContainerEvent::Tab(token.tab_id, TabEvent::Fail),
                    ));
                    assert!(outcome.noop.is_none());
                }
                // For NonPending (history traversal load failure), the core
                // stays `Active` at the moved cursor; host handles error UI.
                true
            }
            EngineCallback::Title(token, title) => {
                if !self.is_live_metadata_owner(token) {
                    self.dropped_callbacks += 1;
                    return false;
                }
                self.workspace.handle(WorkspaceEvent::Container(
                    token.window_id,
                    ContainerEvent::SetTitle(token.tab_id, Some(title)),
                ));
                true
            }
            EngineCallback::Favicon(token, favicon) => {
                if !self.is_live_metadata_owner(token) {
                    self.dropped_callbacks += 1;
                    return false;
                }
                self.workspace.handle(WorkspaceEvent::Container(
                    token.window_id,
                    ContainerEvent::SetFavicon(token.tab_id, Some(favicon)),
                ));
                true
            }
        }
    }

    fn is_live_metadata_owner(&self, token: AttemptToken) -> bool {
        if token.generation != self.generation {
            return false;
        }
        let key = (token.window_id, token.tab_id);
        if let Some(active) = self.active_loads.get(&key) {
            return active.token == token;
        }
        self.committed_docs.get(&key) == Some(&token)
    }

    /// Restores workspace from session text, invalidating all prior engine
    /// tokens and reconciling restored `Loading` tabs under `resume_pending`.
    fn restore_workspace(
        &mut self,
        session_text: &str,
        resume_pending: bool,
    ) -> BTreeMap<(u64, u64), AttemptToken> {
        let restored = Workspace::from_workspace_text(session_text).expect("valid workspace text");
        // Invalidate all pre-restore engine operations.
        for (_, attempt) in std::mem::take(&mut self.active_loads) {
            self.cancelled_tokens.push(attempt.token);
        }
        self.committed_docs.clear();
        self.generation += 1;
        self.workspace = restored;

        let mut resumed_tokens = BTreeMap::new();
        let snapshot = self.workspace.state();
        for window in &snapshot.windows {
            for tab in &window.container.tabs {
                match tab.state.phase {
                    TabPhase::Loading => {
                        if resume_pending {
                            let url = tab
                                .state
                                .pending_url
                                .clone()
                                .expect("loading tab has pending_url");
                            let token = self.alloc_token(window.id, tab.id);
                            self.active_loads.insert(
                                (window.id, tab.id),
                                ActiveAttempt {
                                    token,
                                    kind: AttemptKind::Pending,
                                    url,
                                },
                            );
                            resumed_tokens.insert((window.id, tab.id), token);
                        } else {
                            self.workspace.handle(WorkspaceEvent::Container(
                                window.id,
                                ContainerEvent::Tab(tab.id, TabEvent::Stop),
                            ));
                        }
                    }
                    TabPhase::Active => {
                        let url = tab
                            .state
                            .current_url
                            .clone()
                            .expect("active tab has current_url");
                        let token = self.alloc_token(window.id, tab.id);
                        self.active_loads.insert(
                            (window.id, tab.id),
                            ActiveAttempt {
                                token,
                                kind: AttemptKind::NonPending,
                                url,
                            },
                        );
                        self.committed_docs.insert((window.id, tab.id), token);
                        resumed_tokens.insert((window.id, tab.id), token);
                    }
                    TabPhase::Empty => {}
                }
            }
        }
        resumed_tokens
    }
}

#[test]
fn overlapping_loads_drop_superseded_callbacks_and_metadata() {
    let mut host = SyntheticAsyncHost::new();
    let w = host.new_window();
    let (t, t1) = host.new_tab(w, Some("https://slow.test/"));
    let t1 = t1.expect("initial load token");

    // Agent navigates elsewhere before slow.test finishes.
    let t2 = host.navigate(w, t, "https://fast.test/");
    assert_eq!(host.cancelled_tokens, vec![t1]);

    // Delayed title, favicon, and commit arrive from superseded attempt 1: all dropped.
    assert!(!host.deliver(EngineCallback::Title(t1, "Slow Title".into())));
    assert!(!host.deliver(EngineCallback::Favicon(
        t1,
        "https://slow.test/fav.ico".into()
    )));
    assert!(!host.deliver(EngineCallback::Commit(t1)));
    assert_eq!(host.dropped_callbacks, 3);

    // Tab must still be loading fast.test with no poisoned metadata.
    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Loading);
    assert_eq!(tab.state.pending_url.as_deref(), Some("https://fast.test/"));
    assert_eq!(tab.title, None);
    assert_eq!(tab.favicon, None);

    // Attempt 2 reports metadata and commits cleanly.
    assert!(host.deliver(EngineCallback::Title(t2, "Fast Title".into())));
    assert!(host.deliver(EngineCallback::Favicon(
        t2,
        "https://fast.test/fav.ico".into()
    )));
    assert!(host.deliver(EngineCallback::Commit(t2)));

    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Active);
    assert_eq!(tab.state.current_url.as_deref(), Some("https://fast.test/"));
    assert_eq!(tab.title.as_deref(), Some("Fast Title"));
    assert_eq!(tab.favicon.as_deref(), Some("https://fast.test/fav.ico"));
    assert!(!tab.state.can_back);
}

#[test]
fn cancellation_and_duplicate_terminal_callbacks_are_safe() {
    let mut host = SyntheticAsyncHost::new();
    let w = host.new_window();
    let (t, t1) = host.new_tab(w, Some("https://a.test/"));
    let t1 = t1.unwrap();
    assert!(host.deliver(EngineCallback::Title(t1, "Page A".into())));
    assert!(host.deliver(EngineCallback::Commit(t1)));

    // Duplicate commit for already-settled attempt 1 is dropped by host.
    assert!(!host.deliver(EngineCallback::Commit(t1)));
    // Even if unguarded, core returns UnexpectedEvent no-op.
    let unguarded = host.workspace.handle(WorkspaceEvent::Container(
        w,
        ContainerEvent::Tab(t, TabEvent::Commit),
    ));
    assert_eq!(
        unguarded
            .container_outcome
            .unwrap()
            .tab_outcome
            .unwrap()
            .noop,
        Some(NoOpReason::UnexpectedEvent)
    );

    // Start second navigation, then cancel via Stop.
    let t2 = host.navigate(w, t, "https://b.test/");
    host.stop(w, t);
    assert!(!host.deliver(EngineCallback::Fail(t2)));
    assert!(!host.deliver(EngineCallback::Commit(t2)));

    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Active);
    assert_eq!(tab.state.current_url.as_deref(), Some("https://a.test/"));
    assert_eq!(tab.title.as_deref(), Some("Page A"));
}

#[test]
fn history_traversal_distinguishes_non_pending_loads_and_failure_stays_active() {
    let mut host = SyntheticAsyncHost::new();
    let w = host.new_window();
    let (t, t1) = host.new_tab(w, Some("https://a.test/"));
    assert!(host.deliver(EngineCallback::Title(t1.unwrap(), "A".into())));
    assert!(host.deliver(EngineCallback::Commit(t1.unwrap())));

    let t2 = host.navigate(w, t, "https://b.test/");
    assert!(host.deliver(EngineCallback::Title(t2, "B".into())));
    assert!(host.deliver(EngineCallback::Commit(t2)));

    // Back moves cursor immediately and stays Active while emitting StartLoad.
    let back_token = host.back(w, t).expect("back emits StartLoad");
    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Active);
    assert_eq!(tab.state.current_url.as_deref(), Some("https://a.test/"));
    assert_eq!(tab.title.as_deref(), Some("A"));
    assert!(tab.state.can_forward);

    // If the engine fails while loading the historical entry, the core stays
    // Active at `a.test` (no spurious `Fail` sent to core).
    assert!(host.deliver(EngineCallback::Fail(back_token)));
    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Active);
    assert_eq!(tab.state.current_url.as_deref(), Some("https://a.test/"));
    assert!(tab.state.can_forward);

    // Reload enters Loading and commits normally.
    let reload_token = host.reload(w, t).expect("reload emits StartLoad");
    assert_eq!(
        host.workspace.state().windows[0].container.tabs[0]
            .state
            .phase,
        TabPhase::Loading
    );
    assert!(host.deliver(EngineCallback::Commit(reload_token)));
    assert_eq!(
        host.workspace.state().windows[0].container.tabs[0]
            .state
            .phase,
        TabPhase::Active
    );

    // Forward completes without emitting Commit.
    let fwd_token = host.forward(w, t).expect("forward emits StartLoad");
    assert!(host.deliver(EngineCallback::Commit(fwd_token)));
    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.current_url.as_deref(), Some("https://b.test/"));
    assert_eq!(tab.title.as_deref(), Some("B"));
}

#[test]
fn close_and_reopen_isolates_stale_callbacks() {
    let mut host = SyntheticAsyncHost::new();
    let w = host.new_window();
    let (t1_id, t1_load) = host.new_tab(w, Some("https://old.test/"));
    let t1_load = t1_load.unwrap();
    host.close_tab(w, t1_id);

    let (t2_id, t2_load) = host.new_tab(w, Some("https://new.test/"));
    assert_eq!(t2_id, 2);

    // Stale callback from closed tab 1 is dropped by host; even raw core route
    // returns UnknownTab.
    assert!(!host.deliver(EngineCallback::Commit(t1_load)));
    let raw = host.workspace.handle(WorkspaceEvent::Container(
        w,
        ContainerEvent::Tab(t1_id, TabEvent::Commit),
    ));
    assert_eq!(
        raw.container_outcome.unwrap().noop,
        Some(ContainerNoOpReason::UnknownTab)
    );

    assert!(host.deliver(EngineCallback::Commit(t2_load.unwrap())));
    let tabs = &host.workspace.state().windows[0].container.tabs;
    assert_eq!(tabs.len(), 1);
    assert_eq!(tabs[0].id, 2);
    assert_eq!(
        tabs[0].state.current_url.as_deref(),
        Some("https://new.test/")
    );
}

#[test]
fn session_restore_invalidates_old_generation_and_reconciles_pending_loads() {
    let mut host = SyntheticAsyncHost::new();
    let w = host.new_window();
    let (t, t1) = host.new_tab(w, Some("https://committed.test/"));
    assert!(host.deliver(EngineCallback::Title(t1.unwrap(), "Committed".into())));
    assert!(host.deliver(EngineCallback::Commit(t1.unwrap())));

    // Start a pending load and snapshot the workspace mid-load.
    let pre_restore_token = host.navigate(w, t, "https://in-flight.test/");
    let saved = host.workspace.to_workspace_text();

    // Policy A: resume pending load under a new generation.
    let resumed = host.restore_workspace(&saved, true);
    let resumed_token = *resumed.get(&(w, t)).expect("resumed token");
    assert!(resumed_token.generation > pre_restore_token.generation);

    // Pre-restore callback from old generation is dropped.
    assert!(!host.deliver(EngineCallback::Commit(pre_restore_token)));
    assert_eq!(
        host.workspace.state().windows[0].container.tabs[0]
            .state
            .phase,
        TabPhase::Loading
    );

    // New-generation commit succeeds and advances history.
    assert!(host.deliver(EngineCallback::Title(resumed_token, "In Flight".into())));
    assert!(host.deliver(EngineCallback::Commit(resumed_token)));
    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Active);
    assert_eq!(
        tab.state.current_url.as_deref(),
        Some("https://in-flight.test/")
    );
    assert_eq!(tab.title.as_deref(), Some("In Flight"));
    assert!(tab.state.can_back);

    // Policy B: settle pending load with Stop on restore.
    let settled = host.restore_workspace(&saved, false);
    assert!(!settled.contains_key(&(w, t)));
    let tab = &host.workspace.state().windows[0].container.tabs[0];
    assert_eq!(tab.state.phase, TabPhase::Active);
    assert_eq!(
        tab.state.current_url.as_deref(),
        Some("https://committed.test/")
    );
    assert_eq!(tab.title.as_deref(), Some("Committed"));
    assert!(!tab.state.can_back);
}
