//! Totality + canonical round-trip oracle over the workspace envelope
//! (ADR-012, ADR-021): any host-provided text parses or reasons — never
//! panics — and accepted text preserves full structural equality, canonical
//! serialization idempotence, panic-free single-line `observe_text()`, and
//! post-restore mutability.
#![no_main]

use browser_core::{Workspace, WorkspaceEvent};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else {
        return;
    };
    let Ok(workspace) = Workspace::from_workspace_text(text) else {
        return;
    };
    let view = workspace.state();
    let obs = workspace.observe_text();
    assert!(
        !obs.is_empty(),
        "observation text must render for any restored workspace"
    );
    let total_tabs: usize = view.windows.iter().map(|w| w.container.tabs.len()).sum();
    assert_eq!(
        obs.lines().count(),
        1 + view.windows.len() + total_tabs,
        "observation text broke single-line framing"
    );
    let serialized = workspace.to_workspace_text();
    let reparsed = Workspace::from_workspace_text(&serialized)
        .expect("workspace re-parse must accept own bytes");
    assert_eq!(
        reparsed.state(),
        view,
        "workspace round-trip changed the state view"
    );
    assert_eq!(
        reparsed, workspace,
        "workspace round-trip changed full workspace state"
    );
    assert_eq!(
        reparsed.to_workspace_text(),
        serialized,
        "workspace serialization is not idempotent"
    );
    // Post-restore mutation must never panic (e.g. next_id == u64::MAX).
    let mut mutated = reparsed;
    let _ = mutated.handle(WorkspaceEvent::NewWindow);
});
