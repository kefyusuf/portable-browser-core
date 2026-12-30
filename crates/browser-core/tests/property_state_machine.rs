//! Standard error-trait checks, large-session O(n) parser tests, and
//! property-based state-machine tests (#34).

use std::error::Error;

use browser_core::{
    ContainerEvent, NoOpReason, SessionParseError, SnapshotError, TabContainer, TabEvent,
    TabMachine, TabSnapshot, Workspace, WorkspaceEvent, WorkspaceParseError, WorkspaceSessionError,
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
    match idx % 6 {
        0 => "Example Title".into(),
        1 => "tilde~and\\slash\"quote".into(),
        2 => "".into(),             // ADR-022 empty rejection
        3 => "bad\nnewline".into(), // control-byte rejection
        4 => "Page Two".into(),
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
        (0u8..5, 0u8..6, prop::option::of(0u8..6)).prop_map(|(w, t, m)| Op::SetTitle(w, t, m)),
        (0u8..5, 0u8..6, prop::option::of(0u8..6)).prop_map(|(w, t, m)| Op::SetFavicon(w, t, m)),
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

        // 3. Every advertised action in observe_text() is legal (never UnexpectedEvent).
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
                let actions_part = rest
                    .split(" actions=")
                    .nth(1)
                    .expect("actions segment present")
                    .split_whitespace()
                    .next()
                    .unwrap();
                for action in actions_part.split(',') {
                    let mut probe = workspace.clone();
                    let event = match action {
                        "back" => ContainerEvent::Tab(tid, TabEvent::Back),
                        "forward" => ContainerEvent::Tab(tid, TabEvent::Forward),
                        "reload" => ContainerEvent::Tab(tid, TabEvent::Reload),
                        "navigate" => ContainerEvent::Tab(tid, TabEvent::Navigate("https://probe.test/".into())),
                        "commit" => ContainerEvent::Tab(tid, TabEvent::Commit),
                        "fail" => ContainerEvent::Tab(tid, TabEvent::Fail),
                        "stop" => ContainerEvent::Tab(tid, TabEvent::Stop),
                        "set_title" => ContainerEvent::SetTitle(tid, Some("Probe".into())),
                        "set_favicon" => ContainerEvent::SetFavicon(tid, Some("https://probe.test/f.ico".into())),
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
