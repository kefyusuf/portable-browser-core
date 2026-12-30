//! Totality + canonical round-trip oracle over the container session
//! format (ADR-009/014/015, ADR-021): any host-provided text parses or
//! reasons — never panics — and accepted text preserves full structural
//! equality, canonical serialization idempotence, and post-restore mutability.
#![no_main]

use browser_core::{ContainerEvent, TabContainer};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else {
        return;
    };
    let Ok(container) = TabContainer::from_session_text(text) else {
        return;
    };
    let view = container.state();
    let serialized = container.to_session_text();
    let reparsed = TabContainer::from_session_text(&serialized)
        .expect("session re-parse must accept own bytes");
    assert_eq!(
        reparsed.state(),
        view,
        "session round-trip changed the state view"
    );
    assert_eq!(
        reparsed, container,
        "session round-trip changed full container state"
    );
    assert_eq!(
        reparsed.to_session_text(),
        serialized,
        "session serialization is not idempotent"
    );
    // Post-restore mutation must never panic (e.g. next_id == u64::MAX).
    let mut mutated = reparsed;
    let _ = mutated.handle(ContainerEvent::NewTab(None));
});
