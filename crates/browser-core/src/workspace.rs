//! A deterministic ordered set of containers ("windows").
//!
//! Pure bookkeeping over host-reported events: window creation with
//! deterministic identities, closing with an explicit activation policy,
//! activation, and id-addressed routing of M3 container events. The
//! workspace never performs a load.

use std::collections::HashSet;

use super::container::{ContainerEvent, ContainerOutcome, ContainerView, TabContainer};
use super::tab::{TabEffect, TabHistory, TabPhase};

/// An event the host submits to the workspace.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkspaceEvent {
    /// Append a fresh window (empty container) at the end and activate it.
    NewWindow,
    /// Remove the addressed window and its container.
    CloseWindow(u64),
    /// Make the addressed window active. Never triggers loads.
    ActivateWindow(u64),
    /// Delegate a container event to the addressed window's container.
    Container(u64, ContainerEvent),
    /// Reposition the addressed window so it sits at the target index
    /// (0-based) afterwards. Ids, containers, and their states are
    /// untouched (ADR-018).
    MoveWindow(u64, usize),
}

/// Why a workspace event produced no transition. The workspace is total:
/// invalid events are no-ops, never panics.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceNoOpReason {
    /// No window with the addressed id exists.
    UnknownWindow,
    /// The requested workspace position does not exist; the core never clamps.
    IndexOutOfRange,
    /// The sequential window id counter cannot advance without overflowing `u64` (ADR-023).
    IdSpaceExhausted,
}

impl WorkspaceNoOpReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownWindow => "unknown_window",
            Self::IndexOutOfRange => "index_out_of_range",
            Self::IdSpaceExhausted => "id_space_exhausted",
        }
    }
}

/// A per-window summary in the workspace view.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WindowSummary {
    pub id: u64,
    pub is_active: bool,
    pub container: ContainerView,
}

/// A read-only view of the workspace for hosts and fixtures.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceView {
    /// The active window's id, or `None` when the workspace is empty.
    pub active_window_id: Option<u64>,
    /// All windows in creation order.
    pub windows: Vec<WindowSummary>,
}

/// The result of one workspace event: the new view, the surfaced load
/// request, the routed container's outcome (when exactly one container was
/// consulted), and the no-op reason when the event did not transition.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceOutcome {
    pub view: WorkspaceView,
    pub effect: TabEffect,
    pub container_outcome: Option<ContainerOutcome>,
    pub noop: Option<WorkspaceNoOpReason>,
}

/// Why a window-scoped session operation failed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceSessionError {
    /// No window with the addressed id exists.
    UnknownWindow,
    /// The session text was rejected by the M6 parser.
    MalformedSession,
}

impl WorkspaceSessionError {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownWindow => "unknown_window",
            Self::MalformedSession => "malformed_session",
        }
    }
}

impl std::fmt::Display for WorkspaceSessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for WorkspaceSessionError {}

/// Why a tab-history lookup failed (ADR-029).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TabHistoryError {
    /// No window with the addressed id exists.
    UnknownWindow,
    /// No tab with the addressed id exists in that window.
    UnknownTab,
}

impl TabHistoryError {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownWindow => "unknown_window",
            Self::UnknownTab => "unknown_tab",
        }
    }
}

impl std::fmt::Display for TabHistoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for TabHistoryError {}

#[derive(Clone, Debug, Eq, PartialEq)]
struct WindowSlot {
    id: u64,
    container: TabContainer,
}

/// An ordered window set over M3 containers.
///
/// Deterministic: the same event sequence over a fresh workspace yields
/// identical ids, states, and effects on every platform. Window ids come
/// from a sequential counter starting at 1 and are never reused.
///
/// # Examples
///
/// ```
/// use browser_core::{ContainerEvent, TabEvent, Workspace, WorkspaceEvent};
///
/// let mut workspace = Workspace::new();
/// workspace.handle(WorkspaceEvent::NewWindow);
/// workspace.handle(WorkspaceEvent::Container(
///     1,
///     ContainerEvent::NewTab(Some("https://example.com/".into())),
/// ));
/// workspace.handle(WorkspaceEvent::Container(1, ContainerEvent::Tab(1, TabEvent::Commit)));
///
/// assert!(workspace.observe_text().contains("tab 1 active url=https://example.com/"));
/// let restored = Workspace::from_workspace_text(&workspace.to_workspace_text())?;
/// assert_eq!(restored, workspace);
/// # Ok::<(), Box<dyn std::error::Error>>(())
/// ```
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Workspace {
    windows: Vec<WindowSlot>,
    active: Option<u64>,
    next_id: u64,
}

impl Default for Workspace {
    fn default() -> Self {
        Self {
            windows: Vec::new(),
            active: None,
            next_id: 1,
        }
    }
}

impl Workspace {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The next sequential window id to be assigned (always `>= 1` and
    /// strictly greater than every live window's id).
    #[must_use]
    pub fn next_id(&self) -> u64 {
        self.next_id
    }

    /// The largest `next_id` counter across all embedded window containers
    /// (`1` when the workspace has no windows).
    #[must_use]
    pub fn max_container_next_id(&self) -> u64 {
        self.windows
            .iter()
            .map(|slot| slot.container.next_id())
            .max()
            .unwrap_or(1)
    }

    /// The addressed window container's `next_id` counter, or `None` when the
    /// window does not exist (ADR-029).
    #[must_use]
    pub fn container_next_id(&self, window: u64) -> Option<u64> {
        let index = self.window_index(window)?;
        Some(self.windows[index].container.next_id())
    }

    /// Read-only view of the addressed tab's committed history and cursor
    /// (ADR-029).
    pub fn tab_history(&self, window: u64, tab: u64) -> Result<TabHistory, TabHistoryError> {
        let index = self
            .window_index(window)
            .ok_or(TabHistoryError::UnknownWindow)?;
        self.windows[index]
            .container
            .tab_history(tab)
            .ok_or(TabHistoryError::UnknownTab)
    }

    #[must_use]
    pub fn state(&self) -> WorkspaceView {
        WorkspaceView {
            active_window_id: self.active,
            windows: self
                .windows
                .iter()
                .map(|slot| WindowSummary {
                    id: slot.id,
                    is_active: self.active == Some(slot.id),
                    container: slot.container.state(),
                })
                .collect(),
        }
    }

    pub fn handle(&mut self, event: WorkspaceEvent) -> WorkspaceOutcome {
        match event {
            WorkspaceEvent::NewWindow => self.new_window(),
            WorkspaceEvent::CloseWindow(id) => self.close_window(id),
            WorkspaceEvent::ActivateWindow(id) => self.activate_window(id),
            WorkspaceEvent::Container(id, container_event) => self.route(id, container_event),
            WorkspaceEvent::MoveWindow(id, to_index) => self.move_window(id, to_index),
        }
    }

    fn new_window(&mut self) -> WorkspaceOutcome {
        let Some(next_id) = self.next_id.checked_add(1) else {
            return self.finish(
                TabEffect::None,
                None,
                Some(WorkspaceNoOpReason::IdSpaceExhausted),
            );
        };
        let id = self.next_id;
        self.next_id = next_id;
        self.windows.push(WindowSlot {
            id,
            container: TabContainer::new(),
        });
        self.active = Some(id);
        self.finish(TabEffect::None, None, None)
    }

    fn close_window(&mut self, id: u64) -> WorkspaceOutcome {
        let Some(index) = self.window_index(id) else {
            return self.finish(
                TabEffect::None,
                None,
                Some(WorkspaceNoOpReason::UnknownWindow),
            );
        };
        self.windows.remove(index);
        if self.active == Some(id) {
            // The ADR-006 policy mirrored at the window level: right
            // neighbor, else left neighbor, else the workspace is empty.
            self.active = if index < self.windows.len() {
                Some(self.windows[index].id)
            } else if index > 0 {
                Some(self.windows[index - 1].id)
            } else {
                None
            };
        }
        self.finish(TabEffect::None, None, None)
    }

    fn activate_window(&mut self, id: u64) -> WorkspaceOutcome {
        if self.window_index(id).is_none() {
            return self.finish(
                TabEffect::None,
                None,
                Some(WorkspaceNoOpReason::UnknownWindow),
            );
        }
        self.active = Some(id);
        self.finish(TabEffect::None, None, None)
    }

    fn route(&mut self, id: u64, container_event: ContainerEvent) -> WorkspaceOutcome {
        let Some(index) = self.window_index(id) else {
            return self.finish(
                TabEffect::None,
                None,
                Some(WorkspaceNoOpReason::UnknownWindow),
            );
        };
        let outcome = self.windows[index].container.handle(container_event);
        self.finish(outcome.effect.clone(), Some(outcome), None)
    }

    /// The M6 session text of the addressed window's container, or `None`
    /// when the window does not exist. Pure access for host bridges.
    #[must_use]
    pub fn container_session_text(&self, window: u64) -> Option<String> {
        let index = self.window_index(window)?;
        Some(self.windows[index].container.to_session_text())
    }

    /// Replaces the addressed window's container with one parsed from M6
    /// session text. Pure; the new container starts with no pending outcome.
    pub fn set_container_session_text(
        &mut self,
        window: u64,
        text: &str,
    ) -> Result<(), WorkspaceSessionError> {
        let index = self
            .window_index(window)
            .ok_or(WorkspaceSessionError::UnknownWindow)?;
        let container = TabContainer::from_session_text(text)
            .map_err(|_| WorkspaceSessionError::MalformedSession)?;
        self.windows[index].container = container;
        Ok(())
    }

    fn move_window(&mut self, id: u64, to_index: usize) -> WorkspaceOutcome {
        let Some(from) = self.window_index(id) else {
            return self.finish(
                TabEffect::None,
                None,
                Some(WorkspaceNoOpReason::UnknownWindow),
            );
        };
        if to_index >= self.windows.len() {
            return self.finish(
                TabEffect::None,
                None,
                Some(WorkspaceNoOpReason::IndexOutOfRange),
            );
        }
        if from != to_index {
            // Position is the only thing that changes: identity, containers,
            // and their states move with the slot; activation follows the id.
            let slot = self.windows.remove(from);
            self.windows.insert(to_index, slot);
        }
        self.finish(TabEffect::None, None, None)
    }

    fn window_index(&self, id: u64) -> Option<usize> {
        self.windows.iter().position(|slot| slot.id == id)
    }

    fn finish(
        &self,
        effect: TabEffect,
        container_outcome: Option<ContainerOutcome>,
        noop: Option<WorkspaceNoOpReason>,
    ) -> WorkspaceOutcome {
        WorkspaceOutcome {
            view: self.state(),
            effect,
            container_outcome,
            noop,
        }
    }
}

const WORKSPACE_MAGIC: &str = "browser-core-workspace\t1";

/// Why workspace text could not be parsed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WorkspaceParseError;

impl WorkspaceParseError {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        "malformed_workspace"
    }
}

impl std::fmt::Display for WorkspaceParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for WorkspaceParseError {}

impl Workspace {
    /// The agent observation text (ADR-019, amended by ADR-024 and ADR-028): a
    /// deterministic, compact, token-efficient projection of the workspace
    /// for LLM prompts. Line 1 summarizes the strip; one line per window;
    /// one line per tab with its phase, escaped URLs, quoted title/favicon,
    /// phase-derived agent-owned action list, and `[active]` marker.
    #[must_use]
    pub fn observe_text(&self) -> String {
        let mut out = String::new();
        out.push_str("workspace windows=");
        out.push_str(&self.windows.len().to_string());
        out.push_str(" active=");
        match self.active {
            Some(id) => out.push_str(&id.to_string()),
            None => out.push('-'),
        }
        out.push('\n');
        for slot in &self.windows {
            let view = slot.container.state();
            out.push_str("window ");
            out.push_str(&slot.id.to_string());
            if self.active == Some(slot.id) {
                out.push_str(" [active]");
            }
            out.push('\n');
            for tab in &view.tabs {
                let phase = match tab.state.phase {
                    TabPhase::Empty => "empty",
                    TabPhase::Loading => "loading",
                    TabPhase::Active => "active",
                };
                out.push_str("  tab ");
                out.push_str(&tab.id.to_string());
                out.push(' ');
                out.push_str(phase);
                if let Some(url) = &tab.state.current_url {
                    out.push_str(" url=");
                    out.push_str(&escape_observation_url(url));
                }
                if tab.state.phase == TabPhase::Loading {
                    if let Some(pending) = &tab.state.pending_url {
                        out.push_str(" pending=");
                        out.push_str(&escape_observation_url(pending));
                    }
                }
                if let Some(title) = &tab.title {
                    out.push_str(" title=");
                    out.push_str(&quote_observation_value(title));
                }
                if let Some(favicon) = &tab.favicon {
                    out.push_str(" favicon=");
                    out.push_str(&quote_observation_value(favicon));
                }
                out.push_str(" actions=");
                let actions = tab_actions(tab);
                if actions.is_empty() {
                    out.push('-');
                } else {
                    out.push_str(&actions.join(","));
                }
                if tab.is_active {
                    out.push_str(" [active]");
                }
                out.push('\n');
            }
        }
        out
    }

    /// Serializes the complete workspace state to deterministic text,
    /// embedding each window's M6 container session verbatim. The core
    /// performs no I/O; hosts own reading and writing the bytes.
    #[must_use]
    pub fn to_workspace_text(&self) -> String {
        let mut out = String::new();
        out.push_str(WORKSPACE_MAGIC);
        out.push('\n');
        out.push_str("header\t");
        out.push_str(&self.windows.len().to_string());
        out.push('\t');
        out.push_str(&self.next_id.to_string());
        out.push('\t');
        match self.active {
            Some(id) => out.push_str(&id.to_string()),
            None => out.push('-'),
        }
        out.push('\n');
        for slot in &self.windows {
            out.push_str("window\t");
            out.push_str(&slot.id.to_string());
            out.push('\n');
            out.push_str(&slot.container.to_session_text());
        }
        out
    }

    /// Parses workspace text produced by `to_workspace_text`, validating the
    /// envelope and every embedded M6 container block. Total: malformed
    /// input yields `WorkspaceParseError`, never a panic.
    pub fn from_workspace_text(text: &str) -> Result<Self, WorkspaceParseError> {
        let mut lines: Vec<&str> = text.split('\n').collect();
        if lines.last() == Some(&"") {
            lines.pop();
        }

        if lines.first() != Some(&WORKSPACE_MAGIC) {
            return Err(WorkspaceParseError);
        }

        let header: Vec<&str> = lines
            .get(1)
            .ok_or(WorkspaceParseError)?
            .split('\t')
            .collect();
        if header.len() != 4 || header[0] != "header" {
            return Err(WorkspaceParseError);
        }
        let window_count: usize = header[1].parse().map_err(|_| WorkspaceParseError)?;
        let next_id: u64 = header[2].parse().map_err(|_| WorkspaceParseError)?;
        if next_id == 0 {
            return Err(WorkspaceParseError);
        }
        let active: Option<u64> = match header[3] {
            "-" => None,
            value => Some(value.parse().map_err(|_| WorkspaceParseError)?),
        };

        // The header's window count is untrusted: never pre-allocate from it
        // (M21 fuzz finding — same totality repair as the container parser).
        // The `cursor != lines.len()` check below stays the gate.
        let mut windows = Vec::new();
        let mut seen_ids = HashSet::new();
        let mut cursor = 2usize;
        for _ in 0..window_count {
            let line = lines.get(cursor).ok_or(WorkspaceParseError)?;
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.len() != 2 || fields[0] != "window" {
                return Err(WorkspaceParseError);
            }
            let id: u64 = fields[1].parse().map_err(|_| WorkspaceParseError)?;
            if id == 0 || id >= next_id || !seen_ids.insert(id) {
                return Err(WorkspaceParseError);
            }

            // The embedded container block is exactly the M6 session text:
            // magic (v1 or v2 — readers accept both per ADR-014), container
            // header (with the tab count), and tab lines.
            let block_start = cursor + 1;
            let magic_ok = matches!(
                lines.get(block_start),
                Some(&super::container::SESSION_MAGIC | &super::container::SESSION_MAGIC_V1)
            );
            if !magic_ok {
                return Err(WorkspaceParseError);
            }
            let container_header: Vec<&str> = lines
                .get(block_start + 1)
                .ok_or(WorkspaceParseError)?
                .split('\t')
                .collect();
            if container_header.len() != 4 || container_header[0] != "header" {
                return Err(WorkspaceParseError);
            }
            let tab_count: usize = container_header[1]
                .parse()
                .map_err(|_| WorkspaceParseError)?;
            let block_end = block_start
                .checked_add(2)
                .and_then(|end| end.checked_add(tab_count))
                .ok_or(WorkspaceParseError)?;
            if block_end > lines.len() {
                return Err(WorkspaceParseError);
            }
            let container = TabContainer::from_session_lines(&lines[block_start..block_end])
                .map_err(|_| WorkspaceParseError)?;

            windows.push(WindowSlot { id, container });
            cursor = block_end;
        }

        if cursor != lines.len() {
            return Err(WorkspaceParseError);
        }
        match active {
            None if !windows.is_empty() => return Err(WorkspaceParseError),
            Some(id) if !seen_ids.contains(&id) => return Err(WorkspaceParseError),
            _ => {}
        }

        Ok(Self {
            windows,
            active,
            next_id,
        })
    }
}

/// The phase-derived list of agent-owned actions an agent may take on a tab
/// next, in fixed order (ADR-019, amended by ADR-024 and ADR-028).
/// Host-reported engine outcomes (`commit`, `fail`, `set_title`, `set_favicon`)
/// are excluded from the observation projection.
fn tab_actions(tab: &super::container::TabSummary) -> Vec<&'static str> {
    let mut actions = Vec::new();
    // `Back` and `Forward` are rejected as `UnexpectedEvent` while `Loading`
    // (`TabMachine::step_history`), so only advertise them in `Active`.
    if tab.state.phase == TabPhase::Active {
        if tab.state.can_back {
            actions.push("back");
        }
        if tab.state.can_forward {
            actions.push("forward");
        }
        actions.push("reload");
    }
    actions.push("navigate");
    if tab.state.phase == TabPhase::Loading {
        actions.push("stop");
    }
    actions
}

/// Escapes a single control or whitespace character for single-line
/// observation framing (ADR-024).
fn push_escaped_control(out: &mut String, character: char) {
    use std::fmt::Write as _;
    match character {
        '\n' => out.push_str("\\n"),
        '\r' => out.push_str("\\r"),
        '\t' => out.push_str("\\t"),
        other => {
            let _ = write!(out, "\\u{{{:02x}}}", other as u32);
        }
    }
}

/// URLs are emitted verbatim when printable and whitespace-free; control
/// characters and whitespace are escaped so untrusted targets cannot inject
/// lines or split tokens in `observe_text()` (ADR-024).
fn escape_observation_url(value: &str) -> String {
    if !value
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return value.to_owned();
    }
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        if character == '\\' {
            out.push_str("\\\\");
        } else if character.is_control() || character.is_whitespace() {
            push_escaped_control(&mut out, character);
        } else {
            out.push(character);
        }
    }
    out
}

/// Titles and favicons render double-quoted with `"`, `\`, and control
/// characters escaped so observation output stays strictly single-line
/// (ADR-019, amended by ADR-024).
fn quote_observation_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c.is_control() => push_escaped_control(&mut out, c),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}
