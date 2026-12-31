#![cfg(target_arch = "wasm32")]
//! Node-executed tests for the JS bridge, run via wasm-bindgen-test.
//! Empty on host targets; see ADR-011's evidence gate.

use browser_core_wasm::{resolve_navigation, WorkspaceBinding};
use js_sys::{Array, Error, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_test::*;

fn error_message(value: JsValue) -> String {
    value
        .dyn_into::<Error>()
        .expect("session error must be a JS Error instance")
        .message()
        .into()
}

fn get(value: &JsValue, key: &str) -> JsValue {
    Reflect::get(value, &key.into()).expect("property read")
}

fn str_of(value: &JsValue, key: &str) -> Option<String> {
    let property = get(value, key);
    if property.is_null() || property.is_undefined() {
        None
    } else {
        Some(property.as_string().expect("string property"))
    }
}

fn num_of(value: &JsValue, key: &str) -> f64 {
    get(value, key).as_f64().expect("number property")
}

fn f64_of(value: &JsValue) -> f64 {
    value.as_f64().expect("number value")
}

fn window_at(snapshot: &JsValue, index: usize) -> JsValue {
    get(snapshot, "windows")
        .dyn_into::<Array>()
        .expect("windows array")
        .get(index as u32)
}

fn tab_at(snapshot: &JsValue, window_index: usize, tab_index: usize) -> JsValue {
    let container = get(&window_at(snapshot, window_index), "container");
    get(&container, "tabs")
        .dyn_into::<Array>()
        .expect("tabs array")
        .get(tab_index as u32)
}

#[wasm_bindgen_test]
fn resolve_navigation_classifies_all_kinds() {
    let decision = resolve_navigation("example.com");
    assert_eq!(decision.kind(), "url");
    assert_eq!(decision.value(), "https://example.com/");
    assert_eq!(decision.reason(), None);

    let decision = resolve_navigation("rust language");
    assert_eq!(decision.kind(), "search");
    assert_eq!(decision.value(), "rust language");
    assert_eq!(decision.reason(), None);

    let decision = resolve_navigation("rust:tips");
    assert_eq!(decision.kind(), "reject");
    assert_eq!(decision.value(), "");
    assert_eq!(decision.reason(), Some("unsupported_scheme".to_owned()));

    let decision = resolve_navigation("https://");
    assert_eq!(decision.kind(), "reject");
    assert_eq!(decision.reason(), Some("invalid_url".to_owned()));
}

#[wasm_bindgen_test]
fn workspace_lifecycle_and_effect_surfacing() {
    let mut workspace = WorkspaceBinding::new();
    let snapshot = workspace.new_window();
    assert_eq!(num_of(&snapshot, "activeWindowId"), 1.0);
    assert_eq!(
        str_of(&get(&snapshot, "effect"), "type"),
        Some("none".into())
    );
    assert!(get(&snapshot, "noop").is_null());

    let snapshot = workspace.container_new_tab(1, Some("https://a.test/".into()));
    assert_eq!(
        str_of(&get(&snapshot, "effect"), "type"),
        Some("start_load".into())
    );
    assert_eq!(
        Reflect::get(&get(&snapshot, "effect"), &"url".into())
            .expect("effect url")
            .as_string()
            .expect("effect url string"),
        "https://a.test/"
    );
    let tab = tab_at(&snapshot, 0, 0);
    assert_eq!(str_of(&tab, "phase"), Some("loading".into()));
    assert_eq!(str_of(&tab, "pendingUrl"), Some("https://a.test/".into()));

    let snapshot = workspace.container_commit(1, 1);
    let tab = tab_at(&snapshot, 0, 0);
    assert_eq!(str_of(&tab, "phase"), Some("active".into()));
    assert_eq!(str_of(&tab, "currentUrl"), Some("https://a.test/".into()));
    assert_eq!(str_of(&tab, "title"), None);

    let snapshot = workspace.container_set_title(1, 1, Some("Example Domain".into()));
    let tab = tab_at(&snapshot, 0, 0);
    assert_eq!(str_of(&tab, "title"), Some("Example Domain".into()));
}

#[wasm_bindgen_test]
fn invalid_events_return_noop_results_never_throw() {
    let mut workspace = WorkspaceBinding::new();
    // Unknown window: unknown_window, no throw.
    let snapshot = workspace.container_new_tab(9, Some("https://a.test/".into()));
    assert_eq!(str_of(&snapshot, "noop"), Some("unknown_window".into()));
    assert!(get(&snapshot, "activeWindowId").is_null());

    workspace.new_window();
    workspace.container_new_tab(1, Some("https://a.test/".into()));

    // Out-of-range move on an existing tab: index_out_of_range (container layer).
    let snapshot = workspace.container_move_tab(1, 1, 5);
    assert_eq!(str_of(&snapshot, "noop"), Some("index_out_of_range".into()));

    // Control-character title: invalid_title (container layer).
    let snapshot = workspace.container_set_title(1, 1, Some("bad\nline".into()));
    assert_eq!(str_of(&snapshot, "noop"), Some("invalid_title".into()));

    // Back at the history edge: at_boundary (tab-machine layer, surfaced
    // through the container outcome).
    workspace.container_commit(1, 1);
    let snapshot = workspace.container_back(1, 1);
    assert_eq!(str_of(&snapshot, "noop"), Some("at_boundary".into()));
}

#[wasm_bindgen_test]
fn window_level_semantics_mirror_the_core() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();
    workspace.new_window();
    // Closing the active window (2) activates the left neighbor (1): the
    // ADR-006 policy mirrored at the window level.
    let snapshot = workspace.close_window(2);
    assert_eq!(num_of(&snapshot, "activeWindowId"), 1.0);
    assert_eq!(f64_of(&get(&window_at(&snapshot, 0), "id")), 1.0);

    // Each window keeps an independent container: routing to window 1 does
    // not change the fact that the workspace has one window left.
    let snapshot = workspace.container_new_tab(1, Some("https://b.test/".into()));
    assert_eq!(
        str_of(&get(&snapshot, "effect"), "type"),
        Some("start_load".into())
    );
    assert_eq!(f64_of(&get(&snapshot, "activeWindowId")), 1.0);
}

#[wasm_bindgen_test]
fn session_passthrough_round_trips() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();
    workspace.container_new_tab(1, Some("https://a.test/".into()));
    workspace.container_commit(1, 1);
    workspace.container_set_title(1, 1, Some("Example Domain".into()));

    let text = workspace
        .container_session_text(1)
        .expect("session text for window 1");
    assert!(text.starts_with("browser-core-session\t2"));

    // Restore into a second window; the serialized state must be identical.
    workspace.new_window();
    workspace
        .container_set_session_text(2, &text)
        .expect("session text is well-formed");
    let restored = workspace
        .container_session_text(2)
        .expect("session text for window 2");
    assert_eq!(restored, text);

    // Malformed text throws a JS Error with code `"malformed_session"`.
    let error = workspace
        .container_set_session_text(1, "garbage")
        .expect_err("malformed session");
    assert_eq!(error_message(error), "malformed_session");

    // Out-of-range u32 IDs are rejected with `"id_out_of_range"` without mutating state.
    let over_u32 = format!(
        "browser-core-session\t2\nheader\t1\t{}\t1\ntab\t1\t-\t-\n",
        u64::from(u32::MAX) + 1
    );
    let error = workspace
        .container_set_session_text(1, &over_u32)
        .expect_err("id out of u32 range");
    assert_eq!(error_message(error), "id_out_of_range");
    assert_eq!(
        workspace
            .container_session_text(1)
            .expect("window 1 unchanged"),
        text
    );

    // Unknown window throws a JS Error with code `"unknown_window"`.
    let error = workspace
        .container_session_text(42)
        .expect_err("unknown window");
    assert_eq!(error_message(error), "unknown_window");
}

#[wasm_bindgen_test]
fn favicon_flows_through_the_bridge() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();
    workspace.container_new_tab(1, Some("https://a.test/".into()));
    workspace.container_commit(1, 1);
    let snapshot = workspace.container_set_favicon(1, 1, Some("https://a.test/icon.ico".into()));
    assert!(get(&snapshot, "noop").is_null());
    let tab = tab_at(&snapshot, 0, 0);
    assert_eq!(
        str_of(&tab, "favicon"),
        Some("https://a.test/icon.ico".into())
    );

    // Session passthrough carries the favicon segment (v2): untitled entry
    // first, then the three-segment form once the title is reported.
    let text = workspace
        .container_session_text(1)
        .expect("session text for window 1");
    assert!(text.contains("https://a.test/~~https://a.test/icon.ico"));
    workspace.container_set_title(1, 1, Some("Example Domain".into()));
    let text = workspace
        .container_session_text(1)
        .expect("session text for window 1");
    assert!(text.contains("https://a.test/~Example Domain~https://a.test/icon.ico"));
}

#[wasm_bindgen_test]
fn observation_text_flows_through_the_bridge() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();

    // Empty phase: only `navigate`.
    workspace.container_new_tab(1, None);
    assert_eq!(
        workspace.observe_text(),
        "workspace windows=1 active=1\nwindow 1 [active]\n  tab 1 empty actions=navigate [active]\n"
    );

    // Loading phase: only `navigate,stop` (no host reports).
    workspace.container_navigate(1, 1, "https://a.test/");
    assert_eq!(
        workspace.observe_text(),
        "workspace windows=1 active=1\nwindow 1 [active]\n  tab 1 loading pending=https://a.test/ actions=navigate,stop [active]\n"
    );

    // Active (neither back nor forward): `reload,navigate`.
    workspace.container_commit(1, 1);
    workspace.container_set_title(1, 1, Some("Page A".into()));
    workspace.container_set_favicon(1, 1, Some("https://a.test/icon.ico".into()));
    assert_eq!(
        workspace.observe_text(),
        "workspace windows=1 active=1\nwindow 1 [active]\n  tab 1 active url=https://a.test/ title=\"Page A\" favicon=\"https://a.test/icon.ico\" actions=reload,navigate [active]\n"
    );

    // Active (back only): `back,reload,navigate`.
    workspace.container_navigate(1, 1, "https://b.test/");
    workspace.container_commit(1, 1);
    assert_eq!(
        workspace.observe_text(),
        "workspace windows=1 active=1\nwindow 1 [active]\n  tab 1 active url=https://b.test/ actions=back,reload,navigate [active]\n"
    );

    // Active (both back and forward): `back,forward,reload,navigate`.
    workspace.container_navigate(1, 1, "https://c.test/");
    workspace.container_commit(1, 1);
    workspace.container_back(1, 1);
    assert_eq!(
        workspace.observe_text(),
        "workspace windows=1 active=1\nwindow 1 [active]\n  tab 1 active url=https://b.test/ actions=back,forward,reload,navigate [active]\n"
    );

    // Active (forward only): `forward,reload,navigate`.
    workspace.container_back(1, 1);
    assert_eq!(
        workspace.observe_text(),
        "workspace windows=1 active=1\nwindow 1 [active]\n  tab 1 active url=https://a.test/ title=\"Page A\" favicon=\"https://a.test/icon.ico\" actions=forward,reload,navigate [active]\n"
    );
}

#[wasm_bindgen_test]
fn workspace_session_passthrough_round_trips() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();
    workspace.container_new_tab(1, Some("https://a.test/".into()));
    workspace.container_commit(1, 1);
    workspace.container_set_title(1, 1, Some("Example Domain".into()));

    let text = workspace.workspace_session_text();
    assert!(text.starts_with("browser-core-workspace\t1"));

    // Restore into a fresh binding from the same text; identity holds.
    let mut fresh = WorkspaceBinding::new();
    fresh
        .workspace_set_session_text(&text)
        .expect("workspace text is well-formed");
    assert_eq!(fresh.workspace_session_text(), text);
    let snapshot = fresh.snapshot();
    assert_eq!(num_of(&snapshot, "activeWindowId"), 1.0);
    let tab = tab_at(&snapshot, 0, 0);
    assert_eq!(str_of(&tab, "title"), Some("Example Domain".into()));
    assert_eq!(str_of(&tab, "currentUrl"), Some("https://a.test/".into()));

    // Malformed text throws a JS Error with code `"malformed_workspace"`.
    let error = fresh
        .workspace_set_session_text("garbage")
        .expect_err("malformed workspace");
    assert_eq!(error_message(error), "malformed_workspace");

    // Out-of-range u32 window/tab counters are rejected without mutating state.
    let over_u32_ws = format!(
        "browser-core-workspace\t1\nheader\t0\t{}\t-\n",
        u64::from(u32::MAX) + 1
    );
    let error = fresh
        .workspace_set_session_text(&over_u32_ws)
        .expect_err("workspace id out of u32 range");
    assert_eq!(error_message(error), "id_out_of_range");
    assert_eq!(fresh.workspace_session_text(), text);
}

#[wasm_bindgen_test]
fn move_window_reorders_and_reports_noops() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();
    workspace.new_window();
    let snapshot = workspace.move_window(2, 0);
    assert!(get(&snapshot, "noop").is_null());
    assert_eq!(f64_of(&get(&window_at(&snapshot, 0), "id")), 2.0);
    assert_eq!(f64_of(&get(&window_at(&snapshot, 1), "id")), 1.0);
    assert_eq!(num_of(&snapshot, "activeWindowId"), 2.0);

    let unknown = workspace.move_window(99, 0);
    assert_eq!(str_of(&unknown, "noop"), Some("unknown_window".into()));

    let oob = workspace.move_window(2, 5);
    assert_eq!(str_of(&oob, "noop"), Some("index_out_of_range".into()));
}

#[wasm_bindgen_test]
fn container_replace_url_and_history_query() {
    let mut workspace = WorkspaceBinding::new();
    workspace.new_window();
    workspace.container_new_tab(1, None);

    // Empty tab: ReplaceUrl is unexpected_event; history is empty with null cursor.
    let empty_replace = workspace.container_replace_url(1, 1, "https://x.test/");
    assert_eq!(
        str_of(&empty_replace, "noop"),
        Some("unexpected_event".into())
    );
    assert_eq!(
        str_of(&get(&empty_replace, "effect"), "type"),
        Some("none".into())
    );
    let empty_hist = workspace.container_history(1, 1).expect("empty history");
    let empty_entries = get(&empty_hist, "entries")
        .dyn_into::<Array>()
        .expect("entries array");
    assert_eq!(empty_entries.length(), 0);
    assert!(get(&empty_hist, "cursor").is_null());

    // Loading tab: ReplaceUrl is unexpected_event.
    workspace.container_navigate(1, 1, "https://a.test/");
    workspace.container_set_title(1, 1, Some("Title A".into()));
    workspace.container_set_favicon(1, 1, Some("https://a.test/f.ico".into()));
    let loading_replace = workspace.container_replace_url(1, 1, "https://a.test/final");
    assert_eq!(
        str_of(&loading_replace, "noop"),
        Some("unexpected_event".into())
    );

    // Active tab: ReplaceUrl updates only current entry URL, preserving title/favicon/forward.
    workspace.container_commit(1, 1);
    workspace.container_navigate(1, 1, "https://b.test/");
    workspace.container_commit(1, 1);
    workspace.container_back(1, 1);
    let replaced = workspace.container_replace_url(1, 1, "https://a.test/redirected");
    assert!(get(&replaced, "noop").is_null());
    assert_eq!(
        str_of(&get(&replaced, "effect"), "type"),
        Some("none".into())
    );

    let hist = workspace.container_history(1, 1).expect("active history");
    assert_eq!(num_of(&hist, "cursor"), 0.0);
    let entries = get(&hist, "entries")
        .dyn_into::<Array>()
        .expect("entries array");
    assert_eq!(entries.length(), 2);
    let e0 = entries.get(0);
    assert_eq!(str_of(&e0, "url"), Some("https://a.test/redirected".into()));
    assert_eq!(str_of(&e0, "title"), Some("Title A".into()));
    assert_eq!(str_of(&e0, "favicon"), Some("https://a.test/f.ico".into()));
    let e1 = entries.get(1);
    assert_eq!(str_of(&e1, "url"), Some("https://b.test/".into()));
    assert_eq!(str_of(&e1, "title"), None);
    assert_eq!(str_of(&e1, "favicon"), None);

    // Query error contract (ADR-025/029): throws JS Error with stable code.
    let err_win = workspace
        .container_history(99, 1)
        .expect_err("unknown window");
    assert_eq!(error_message(err_win), "unknown_window");
    let err_tab = workspace.container_history(1, 99).expect_err("unknown tab");
    assert_eq!(error_message(err_tab), "unknown_tab");
}

#[wasm_bindgen_test]
fn u32_allocation_guard_at_tab_and_window_limits() {
    let limit_minus_one = u64::from(u32::MAX) - 1;

    // 1. Tab limit: next_id = u32::MAX - 1 allows one more tab, then refuses.
    let mut ws = WorkspaceBinding::new();
    ws.new_window();
    ws.new_window();
    let near_limit_session = format!("browser-core-session\t2\nheader\t0\t{limit_minus_one}\t-\n");
    ws.container_set_session_text(1, &near_limit_session)
        .expect("near-limit container session restores");

    let ok_tab = ws.container_new_tab(1, Some("https://last.test/".into()));
    assert!(get(&ok_tab, "noop").is_null());
    assert_eq!(
        str_of(&get(&ok_tab, "effect"), "type"),
        Some("start_load".into())
    );
    let last_tab = tab_at(&ok_tab, 0, 0);
    assert_eq!(num_of(&last_tab, "id"), limit_minus_one as f64);

    // Next tab in window 1 is refused with id_space_exhausted and no mutation.
    let before_exhausted = ws.workspace_session_text();
    let refused = ws.container_new_tab(1, Some("https://overflow.test/".into()));
    assert_eq!(str_of(&refused, "noop"), Some("id_space_exhausted".into()));
    assert_eq!(
        str_of(&get(&refused, "effect"), "type"),
        Some("none".into())
    );
    assert_eq!(ws.workspace_session_text(), before_exhausted);

    // Exhausting window 1 does not block window 2 or unknown_window reporting.
    let other_win_tab = ws.container_new_tab(2, None);
    assert!(get(&other_win_tab, "noop").is_null());
    assert_eq!(num_of(&tab_at(&other_win_tab, 1, 0), "id"), 1.0);

    let unknown_win = ws.container_new_tab(999, None);
    assert_eq!(str_of(&unknown_win, "noop"), Some("unknown_window".into()));

    // Saved session with next_id == u32::MAX restores cleanly.
    let saved_container = ws.container_session_text(1).expect("window 1 session text");
    let mut restored_ws = WorkspaceBinding::new();
    restored_ws.new_window();
    restored_ws
        .container_set_session_text(1, &saved_container)
        .expect("container session at u32::MAX restores");
    assert_eq!(
        restored_ws
            .container_session_text(1)
            .expect("restored window 1"),
        saved_container
    );

    // 2. Window limit: next_id = u32::MAX - 1 allows one more window, then refuses.
    let near_limit_ws = format!("browser-core-workspace\t1\nheader\t0\t{limit_minus_one}\t-\n");
    let mut ws2 = WorkspaceBinding::new();
    ws2.workspace_set_session_text(&near_limit_ws)
        .expect("near-limit workspace restores");

    let ok_win = ws2.new_window();
    assert!(get(&ok_win, "noop").is_null());
    assert_eq!(num_of(&ok_win, "activeWindowId"), limit_minus_one as f64);

    let before_win_exhausted = ws2.workspace_session_text();
    let refused_win = ws2.new_window();
    assert_eq!(
        str_of(&refused_win, "noop"),
        Some("id_space_exhausted".into())
    );
    assert_eq!(
        str_of(&get(&refused_win, "effect"), "type"),
        Some("none".into())
    );
    assert_eq!(ws2.workspace_session_text(), before_win_exhausted);

    // Creating a tab inside that window still works (its container counter is 1).
    let tab_in_last_win = ws2.container_new_tab(u32::MAX - 1, None);
    assert!(get(&tab_in_last_win, "noop").is_null());
    assert_eq!(num_of(&tab_at(&tab_in_last_win, 0, 0), "id"), 1.0);

    // Saved workspace with next_id == u32::MAX restores cleanly.
    let saved_ws = ws2.workspace_session_text();
    let mut restored_ws2 = WorkspaceBinding::new();
    restored_ws2
        .workspace_set_session_text(&saved_ws)
        .expect("workspace session at u32::MAX restores");
    assert_eq!(restored_ws2.workspace_session_text(), saved_ws);
}
