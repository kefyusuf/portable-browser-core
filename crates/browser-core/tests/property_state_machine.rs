//! Standard error-trait checks, large-session O(n) parser tests, and
//! property-based state-machine tests (#34).

use std::error::Error;

use browser_core::{
    ContainerEvent, NoOpReason, SessionParseError, SnapshotError, TabContainer, TabEvent,
    TabHistory, TabHistoryError, TabMachine, TabPhase, TabSnapshot, TabSummary, Workspace,
    WorkspaceEvent, WorkspaceParseError, WorkspaceSessionError,
};
use proptest::prelude::*;

#[test]
fn error_types_implement_display_and_std_error() {
    fn propagate_snapshot() -> Result<(), Box<dyn Error>> {
        let bad = TabSnapshot {
            entries: vec![],
            cursor: Some(0),
            pending: None,
        };
        let _ = TabMachine::from_snapshot(bad)?;
        Ok(())
    }

    fn propagate_session() -> Result<(), Box<dyn Error>> {
        let _ = TabContainer::from_session_text("garbage")?;
        Ok(())
    }

    fn propagate_workspace() -> Result<(), Box<dyn Error>> {
        let _ = Workspace::from_workspace_text("garbage")?;
        Ok(())
    }

    fn propagate_workspace_session() -> Result<(), Box<dyn Error>> {
        let mut ws = Workspace::new();
        ws.set_container_session_text(99, "garbage")?;
        Ok(())
    }

    assert_eq!(
        propagate_snapshot().unwrap_err().to_string(),
        SnapshotError.as_str()
    );
    assert_eq!(
        propagate_session().unwrap_err().to_string(),
        SessionParseError.as_str()
    );
    assert_eq!(
        propagate_workspace().unwrap_err().to_string(),
        WorkspaceParseError.as_str()
    );
    assert_eq!(
        propagate_workspace_session().unwrap_err().to_string(),
        WorkspaceSessionError::UnknownWindow.as_str()
    );
    assert_eq!(
        WorkspaceSessionError::MalformedSession.to_string(),
        WorkspaceSessionError::MalformedSession.as_str()
    );
    assert_eq!(
        TabHistoryError::UnknownWindow.to_string(),
        TabHistoryError::UnknownWindow.as_str()
    );
    assert_eq!(
        TabHistoryError::UnknownTab.to_string(),
        TabHistoryError::UnknownTab.as_str()
    );
}

#[test]
fn workspace_history_and_container_next_id_accessors() {
    let mut ws = Workspace::new();
    assert_eq!(ws.container_next_id(1), None);
    assert_eq!(ws.tab_history(1, 1), Err(TabHistoryError::UnknownWindow));

    ws.handle(WorkspaceEvent::NewWindow);
    assert_eq!(ws.container_next_id(1), Some(1));
    assert_eq!(ws.tab_history(1, 1), Err(TabHistoryError::UnknownTab));

    ws.handle(WorkspaceEvent::Container(1, ContainerEvent::NewTab(None)));
    assert_eq!(ws.container_next_id(1), Some(2));
    assert_eq!(
        ws.tab_history(1, 1),
        Ok(TabHistory {
            entries: vec![],
            cursor: None,
        })
    );

    ws.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::Tab(1, TabEvent::Navigate("https://a.test/".into())),
    ));
    ws.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::Tab(1, TabEvent::Commit),
    ));
    ws.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::Tab(1, TabEvent::ReplaceUrl("https://a.test/final".into())),
    ));
    let hist = ws.tab_history(1, 1).expect("tab history exists");
    assert_eq!(hist.cursor, Some(0));
    assert_eq!(hist.entries.len(), 1);
    assert_eq!(hist.entries[0].url, "https://a.test/final");
}

#[test]
fn large_session_and_workspace_parse_linearly_and_round_trip() {
    // 2,500 tabs in one container would be slow under O(n^2) duplicate checks;
    // with HashSet it parses and round-trips in milliseconds.
    let mut container = TabContainer::new();
    for i in 0..2_500 {
        container.handle(ContainerEvent::NewTab(Some(format!(
            "https://example.test/{i}"
        ))));
    }
    let session_text = container.to_session_text();
    let restored = TabContainer::from_session_text(&session_text).expect("2500-tab session parses");
    assert_eq!(restored, container);
    assert_eq!(restored.to_session_text(), session_text);

    // 500 windows in one workspace.
    let mut workspace = Workspace::new();
    for i in 0..500 {
        workspace.handle(WorkspaceEvent::NewWindow);
        let wid = (i + 1) as u64;
        workspace.handle(WorkspaceEvent::Container(
            wid,
            ContainerEvent::NewTab(Some(format!("https://win{wid}.test/"))),
        ));
    }
    let ws_text = workspace.to_workspace_text();
    let restored_ws =
        Workspace::from_workspace_text(&ws_text).expect("500-window workspace parses");
    assert_eq!(restored_ws, workspace);
    assert_eq!(restored_ws.to_workspace_text(), ws_text);
}

#[derive(Clone, Debug)]
enum Op {
    NewWindow,
    CloseWindow(u8),
    ActivateWindow(u8),
    MoveWindow(u8, u8),
    NewTab(u8, Option<u8>),
    CloseTab(u8, u8),
    ActivateTab(u8, u8),
    MoveTab(u8, u8, u8),
    Navigate(u8, u8, u8),
    Commit(u8, u8),
    Fail(u8, u8),
    Stop(u8, u8),
    Back(u8, u8),
    Forward(u8, u8),
    Reload(u8, u8),
    SetTitle(u8, u8, Option<u8>),
    SetFavicon(u8, u8, Option<u8>),
    ReplaceUrl(u8, u8, u8),
}

fn sample_url(idx: u8) -> String {
    match idx % 5 {
        0 => "https://a.test/".into(),
        1 => "https://b.test/path?x=1".into(),
        2 => "https://c~d.test/\\slash".into(),
        3 => "http://localhost:8080/".into(),
        _ => "https://e.test/page".into(),
    }
}

fn sample_meta(idx: u8) -> String {
    match idx % 7 {
        0 => "Example Title".into(),
        1 => "tilde~and\\slash\"quote".into(),
        2 => "".into(),             // ADR-022 empty rejection
        3 => "bad\nnewline".into(), // control-byte rejection
        4 => "Page Two".into(),
        5 => "spoof actions=commit,fail,set_title,set_favicon".into(),
        _ => "https://a.test/fav.ico".into(),
    }
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        Just(Op::NewWindow),
        (0u8..5).prop_map(Op::CloseWindow),
        (0u8..5).prop_map(Op::ActivateWindow),
        (0u8..5, 0u8..5).prop_map(|(w, idx)| Op::MoveWindow(w, idx)),
        (0u8..5, prop::option::of(0u8..5)).prop_map(|(w, url)| Op::NewTab(w, url)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::CloseTab(w, t)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::ActivateTab(w, t)),
        (0u8..5, 0u8..6, 0u8..6).prop_map(|(w, t, idx)| Op::MoveTab(w, t, idx)),
        (0u8..5, 0u8..6, 0u8..5).prop_map(|(w, t, u)| Op::Navigate(w, t, u)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::Commit(w, t)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::Fail(w, t)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::Stop(w, t)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::Back(w, t)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::Forward(w, t)),
        (0u8..5, 0u8..6).prop_map(|(w, t)| Op::Reload(w, t)),
        (0u8..5, 0u8..6, prop::option::of(0u8..7)).prop_map(|(w, t, m)| Op::SetTitle(w, t, m)),
        (0u8..5, 0u8..6, prop::option::of(0u8..7)).prop_map(|(w, t, m)| Op::SetFavicon(w, t, m)),
        (0u8..5, 0u8..6, 0u8..5).prop_map(|(w, t, u)| Op::ReplaceUrl(w, t, u)),
    ]
}

fn apply_op(workspace: &mut Workspace, op: &Op) {
    let view = workspace.state();
    let pick_win = |sel: u8| -> u64 {
        if view.windows.is_empty() || sel == 4 {
            99
        } else {
            view.windows[usize::from(sel) % view.windows.len()].id
        }
    };
    let pick_tab = |wid: u64, sel: u8| -> u64 {
        if sel == 5 {
            return 99;
        }
        view.windows
            .iter()
            .find(|w| w.id == wid)
            .filter(|w| !w.container.tabs.is_empty())
            .map(|w| w.container.tabs[usize::from(sel) % w.container.tabs.len()].id)
            .unwrap_or(99)
    };

    match *op {
        Op::NewWindow => {
            workspace.handle(WorkspaceEvent::NewWindow);
        }
        Op::CloseWindow(w) => {
            workspace.handle(WorkspaceEvent::CloseWindow(pick_win(w)));
        }
        Op::ActivateWindow(w) => {
            workspace.handle(WorkspaceEvent::ActivateWindow(pick_win(w)));
        }
        Op::MoveWindow(w, idx) => {
            workspace.handle(WorkspaceEvent::MoveWindow(pick_win(w), usize::from(idx)));
        }
        Op::NewTab(w, url) => {
            workspace.handle(WorkspaceEvent::Container(
                pick_win(w),
                ContainerEvent::NewTab(url.map(sample_url)),
            ));
        }
        Op::CloseTab(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::CloseTab(pick_tab(wid, t)),
            ));
        }
        Op::ActivateTab(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Activate(pick_tab(wid, t)),
            ));
        }
        Op::MoveTab(w, t, idx) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::MoveTab(pick_tab(wid, t), usize::from(idx)),
            ));
        }
        Op::Navigate(w, t, u) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Navigate(sample_url(u))),
            ));
        }
        Op::Commit(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Commit),
            ));
        }
        Op::Fail(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Fail),
            ));
        }
        Op::Stop(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Stop),
            ));
        }
        Op::Back(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Back),
            ));
        }
        Op::Forward(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Forward),
            ));
        }
        Op::Reload(w, t) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::Reload),
            ));
        }
        Op::SetTitle(w, t, m) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::SetTitle(pick_tab(wid, t), m.map(sample_meta)),
            ));
        }
        Op::SetFavicon(w, t, m) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::SetFavicon(pick_tab(wid, t), m.map(sample_meta)),
            ));
        }
        Op::ReplaceUrl(w, t, u) => {
            let wid = pick_win(w);
            workspace.handle(WorkspaceEvent::Container(
                wid,
                ContainerEvent::Tab(pick_tab(wid, t), TabEvent::ReplaceUrl(sample_url(u))),
            ));
        }
    }
}

const HOST_REPORT_ACTIONS: [&str; 4] = ["commit", "fail", "set_title", "set_favicon"];

/// Extracts the real trailing `actions=` value from a tab observation line
/// (after stripping the leading `"  tab "` prefix), ignoring any spoofed
/// ` actions=` substrings inside quoted `title=` or `favicon=` fields.
fn extract_tab_actions(tab_line_rest: &str) -> &str {
    let without_active = tab_line_rest
        .strip_suffix(" [active]")
        .unwrap_or(tab_line_rest);
    let (_, actions) = without_active
        .rsplit_once(" actions=")
        .expect("actions segment present");
    assert!(
        !actions.chars().any(char::is_whitespace),
        "trailing actions segment must not contain whitespace: {actions:?}"
    );
    actions
}

fn expected_agent_actions(tab: &TabSummary) -> Vec<&'static str> {
    match tab.state.phase {
        TabPhase::Empty => vec!["navigate"],
        TabPhase::Loading => vec!["navigate", "stop"],
        TabPhase::Active => {
            let mut actions = Vec::new();
            if tab.state.can_back {
                actions.push("back");
            }
            if tab.state.can_forward {
                actions.push("forward");
            }
            actions.push("reload");
            actions.push("navigate");
            actions
        }
    }
}

#[test]
fn actions_parser_reads_final_field_even_when_title_or_favicon_spoofs_actions() {
    let mut workspace = Workspace::new();
    workspace.handle(WorkspaceEvent::NewWindow);

    // Tab 1 (Active, inactive slot): title and favicon contain spoofed ` actions=` tokens.
    workspace.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::NewTab(Some("https://a.test/".into())),
    ));
    workspace.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::Tab(1, TabEvent::Commit),
    ));
    workspace.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::SetTitle(1, Some("fake actions=commit,fail [active] trailing".into())),
    ));
    workspace.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::SetFavicon(1, Some("ico actions=set_title,set_favicon".into())),
    ));

    // Tab 2 (Loading, active slot): pending title contains a spoofed ` actions=` token.
    workspace.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::NewTab(Some("https://b.test/".into())),
    ));
    workspace.handle(WorkspaceEvent::Container(
        1,
        ContainerEvent::SetTitle(2, Some("loading actions=commit,fail,set_title".into())),
    ));

    let obs = workspace.observe_text();
    let tab_lines: Vec<&str> = obs
        .lines()
        .filter_map(|line| line.strip_prefix("  tab "))
        .collect();
    assert_eq!(tab_lines.len(), 2);

    // Negative check: a naive first-match split on `" actions="` would read the
    // spoofed title substring instead of the real trailing field.
    assert!(
        tab_lines[0]
            .split(" actions=")
            .nth(1)
            .unwrap()
            .starts_with("commit,fail"),
        "test fixture must contain spoofed actions= in title"
    );

    // The trailing parser must recover the exact real agent-owned actions list.
    let tab1_actions: Vec<&str> = extract_tab_actions(tab_lines[0]).split(',').collect();
    let tab2_actions: Vec<&str> = extract_tab_actions(tab_lines[1]).split(',').collect();
    assert_eq!(tab1_actions, vec!["reload", "navigate"]);
    assert_eq!(tab2_actions, vec!["navigate", "stop"]);
    for action in tab1_actions.iter().chain(tab2_actions.iter()) {
        assert!(
            !HOST_REPORT_ACTIONS.contains(action),
            "host-report action {action:?} must never be advertised"
        );
    }
}

proptest! {
    #[test]
    fn random_workspace_sequences_round_trip_and_match_advertised_actions(
        ops in prop::collection::vec(op_strategy(), 0..60)
    ) {
        let mut workspace = Workspace::new();
        for op in &ops {
            apply_op(&mut workspace, op);
        }

        // 1. Canonical session round-trip preserves full state & idempotence.
        let serialized = workspace.to_workspace_text();
        let restored = Workspace::from_workspace_text(&serialized)
            .expect("serialized workspace must always parse");
        prop_assert_eq!(&restored, &workspace);
        prop_assert_eq!(restored.to_workspace_text(), serialized);

        // 2. Observation framing: exact line count (header + windows + tabs).
        let view = workspace.state();
        let total_tabs: usize = view.windows.iter().map(|w| w.container.tabs.len()).sum();
        let obs = workspace.observe_text();
        let lines: Vec<&str> = obs.lines().collect();
        prop_assert_eq!(lines.len(), 1 + view.windows.len() + total_tabs);

        // 3. `actions=` matches the exact ADR-028 agent-owned list, never
        //    advertises host-report actions, and every advertised action is legal.
        let mut current_window: Option<u64> = None;
        for line in &lines[1..] {
            if let Some(rest) = line.strip_prefix("window ") {
                let id_str = rest.split_whitespace().next().unwrap();
                current_window = Some(id_str.parse::<u64>().unwrap());
                continue;
            }
            if let Some(rest) = line.strip_prefix("  tab ") {
                let wid = current_window.expect("tab follows window");
                let tid = rest.split_whitespace().next().unwrap().parse::<u64>().unwrap();
                let tab_summary = view
                    .windows
                    .iter()
                    .find(|w| w.id == wid)
                    .and_then(|w| w.container.tabs.iter().find(|t| t.id == tid))
                    .expect("observed tab exists in workspace view");

                let actions_part = extract_tab_actions(rest);
                let advertised: Vec<&str> = actions_part.split(',').collect();
                for action in &advertised {
                    prop_assert!(
                        !HOST_REPORT_ACTIONS.contains(action),
                        "host-report action {} must never be advertised in observe_text()",
                        action
                    );
                }
                let expected = expected_agent_actions(tab_summary);
                prop_assert_eq!(
                    &advertised,
                    &expected,
                    "advertised actions mismatch for window {} tab {} ({:?})",
                    wid,
                    tid,
                    tab_summary.state.phase
                );

                for action in advertised {
                    let mut probe = workspace.clone();
                    let event = match action {
                        "back" => ContainerEvent::Tab(tid, TabEvent::Back),
                        "forward" => ContainerEvent::Tab(tid, TabEvent::Forward),
                        "reload" => ContainerEvent::Tab(tid, TabEvent::Reload),
                        "navigate" => ContainerEvent::Tab(tid, TabEvent::Navigate("https://probe.test/".into())),
                        "stop" => ContainerEvent::Tab(tid, TabEvent::Stop),
                        other => panic!("unexpected advertised action {other:?}"),
                    };
                    let outcome = probe.handle(WorkspaceEvent::Container(wid, event));
                    prop_assert!(
                        outcome.noop.is_none(),
                        "action {} failed at workspace layer",
                        action
                    );
                    let c_out = outcome.container_outcome.expect("routed container outcome");
                    prop_assert!(
                        c_out.noop.is_none(),
                        "action {} failed at container layer",
                        action
                    );
                    if let Some(t_out) = c_out.tab_outcome {
                        prop_assert_ne!(
                            t_out.noop,
                            Some(NoOpReason::UnexpectedEvent),
                            "advertised action {} returned UnexpectedEvent",
                            action
                        );
                    }
                }
            }
        }
    }
}
