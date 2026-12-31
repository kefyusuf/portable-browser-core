//! Thin, decision-free JS bridge over the browser decision core.
//!
//! Every decision stays in `browser-core`; this crate only converts types.
//! Event methods are total: invalid events return `{ noop }` results and never
//! throw. Query and session boundary methods (`container_history`,
//! `container_session_text`, `container_set_session_text`,
//! `workspace_set_session_text`) throw a JS `Error` carrying a stable error
//! code message on failure (ADR-025, ADR-029).
//! Returned URLs and `start_load` effects are requests, never authorizations:
//! the JS host owns DNS, fetches, redirects, and execution.

use browser_core::{
    resolve_navigation as core_resolve_navigation, ContainerEvent, NavigationDecision,
    TabContainer, TabEffect, TabEvent, TabPhase, Workspace, WorkspaceEvent,
};
use js_sys::{Array, Error, Object, Reflect};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &str = r#"
export type TabPhase = "empty" | "loading" | "active";

export type TabEffect =
  | { type: "none" }
  | { type: "start_load"; url: string };

export interface TabSummary {
  id: number;
  isActive: boolean;
  title: string | null;
  favicon: string | null;
  phase: TabPhase;
  currentUrl: string | null;
  pendingUrl: string | null;
  canBack: boolean;
  canForward: boolean;
}

export interface ContainerSnapshot {
  activeTabId: number | null;
  tabs: TabSummary[];
}

export interface WindowSummary {
  id: number;
  isActive: boolean;
  container: ContainerSnapshot;
}

export interface WorkspaceSnapshot {
  activeWindowId: number | null;
  windows: WindowSummary[];
  effect: TabEffect;
  noop: string | null;
}

export interface TabHistoryEntry {
  url: string;
  title: string | null;
  favicon: string | null;
}

export interface TabHistory {
  entries: TabHistoryEntry[];
  cursor: number | null;
}
"#;

fn js_error(code: &str) -> JsValue {
    Error::new(code).into()
}

fn fits_u32_counter(next_id: u64) -> bool {
    next_id <= u64::from(u32::MAX)
}

fn set_optional_string(target: &Object, key: &str, value: Option<&str>) {
    let value = match value {
        Some(value) => JsValue::from(value),
        None => JsValue::NULL,
    };
    let _ = Reflect::set(target, &key.into(), &value);
}

fn phase_str(phase: TabPhase) -> &'static str {
    match phase {
        TabPhase::Empty => "empty",
        TabPhase::Loading => "loading",
        TabPhase::Active => "active",
    }
}

fn effect_snapshot(effect: &TabEffect) -> JsValue {
    let effect_obj = Object::new();
    match effect {
        TabEffect::None => {
            let _ = Reflect::set(&effect_obj, &"type".into(), &"none".into());
        }
        TabEffect::StartLoad(url) => {
            let _ = Reflect::set(&effect_obj, &"type".into(), &"start_load".into());
            let _ = Reflect::set(&effect_obj, &"url".into(), &url.into());
        }
    }
    effect_obj.into()
}

/// The shape mirrors the Rust views 1:1 and is the bridge's pinned contract,
/// tested from JS.
fn workspace_snapshot(
    view: &browser_core::WorkspaceView,
    effect: &TabEffect,
    noop: Option<&str>,
) -> JsValue {
    let obj = Object::new();
    let active_window_id = match view.active_window_id {
        Some(id) => JsValue::from_f64(id as f64),
        None => JsValue::NULL,
    };
    let _ = Reflect::set(&obj, &"activeWindowId".into(), &active_window_id);

    let windows = Array::new();
    for window in &view.windows {
        let window_obj = Object::new();
        let _ = Reflect::set(
            &window_obj,
            &"id".into(),
            &JsValue::from_f64(window.id as f64),
        );
        let _ = Reflect::set(&window_obj, &"isActive".into(), &window.is_active.into());

        let container = Object::new();
        let active_tab_id = match window.container.active_id {
            Some(id) => JsValue::from_f64(id as f64),
            None => JsValue::NULL,
        };
        let _ = Reflect::set(&container, &"activeTabId".into(), &active_tab_id);
        let tabs = Array::new();
        for tab in &window.container.tabs {
            let tab_obj = Object::new();
            let _ = Reflect::set(&tab_obj, &"id".into(), &JsValue::from_f64(tab.id as f64));
            let _ = Reflect::set(&tab_obj, &"isActive".into(), &tab.is_active.into());
            set_optional_string(&tab_obj, "title", tab.title.as_deref());
            set_optional_string(&tab_obj, "favicon", tab.favicon.as_deref());
            let _ = Reflect::set(
                &tab_obj,
                &"phase".into(),
                &phase_str(tab.state.phase).into(),
            );
            set_optional_string(&tab_obj, "currentUrl", tab.state.current_url.as_deref());
            set_optional_string(&tab_obj, "pendingUrl", tab.state.pending_url.as_deref());
            let _ = Reflect::set(&tab_obj, &"canBack".into(), &tab.state.can_back.into());
            let _ = Reflect::set(
                &tab_obj,
                &"canForward".into(),
                &tab.state.can_forward.into(),
            );
            tabs.push(&tab_obj);
        }
        let _ = Reflect::set(&container, &"tabs".into(), &tabs.into());
        let _ = Reflect::set(&window_obj, &"container".into(), &container.into());
        windows.push(&window_obj);
    }
    let _ = Reflect::set(&obj, &"windows".into(), &windows.into());
    let _ = Reflect::set(&obj, &"effect".into(), &effect_snapshot(effect));

    let noop = match noop {
        Some(reason) => JsValue::from(reason),
        None => JsValue::NULL,
    };
    let _ = Reflect::set(&obj, &"noop".into(), &noop);
    obj.into()
}

fn tab_history_object(history: &browser_core::TabHistory) -> JsValue {
    let obj = Object::new();
    let entries = Array::new();
    for entry in &history.entries {
        let entry_obj = Object::new();
        let _ = Reflect::set(&entry_obj, &"url".into(), &entry.url.as_str().into());
        set_optional_string(&entry_obj, "title", entry.title.as_deref());
        set_optional_string(&entry_obj, "favicon", entry.favicon.as_deref());
        entries.push(&entry_obj);
    }
    let _ = Reflect::set(&obj, &"entries".into(), &entries.into());
    let cursor = match history.cursor {
        Some(cursor) => JsValue::from_f64(cursor as f64),
        None => JsValue::NULL,
    };
    let _ = Reflect::set(&obj, &"cursor".into(), &cursor);
    obj.into()
}

/// The classification of one address-bar input, mirroring M1 exactly.
#[wasm_bindgen]
pub struct JsDecision {
    kind: String,
    value: String,
    reason: Option<String>,
}

#[wasm_bindgen]
impl JsDecision {
    /// `"url"`, `"search"`, or `"reject"`.
    #[wasm_bindgen(getter)]
    pub fn kind(&self) -> String {
        self.kind.clone()
    }

    /// The normalized URL for `"url"`, the search text for `"search"`, and
    /// the empty string for `"reject"`.
    #[wasm_bindgen(getter)]
    pub fn value(&self) -> String {
        self.value.clone()
    }

    /// The rejection reason for `"reject"`, otherwise `null`.
    #[wasm_bindgen(getter)]
    pub fn reason(&self) -> Option<String> {
        self.reason.clone()
    }
}

/// Classify an address-bar input. Total: any input yields a decision.
#[wasm_bindgen]
pub fn resolve_navigation(input: &str) -> JsDecision {
    match core_resolve_navigation(input) {
        NavigationDecision::Url(url) => JsDecision {
            kind: "url".to_owned(),
            value: url,
            reason: None,
        },
        NavigationDecision::Search(text) => JsDecision {
            kind: "search".to_owned(),
            value: text,
            reason: None,
        },
        NavigationDecision::Rejection(reason) => JsDecision {
            kind: "reject".to_owned(),
            value: String::new(),
            reason: Some(reason.as_str().to_owned()),
        },
    }
}

/// A thin, synchronous bridge over one M7 workspace.
#[wasm_bindgen]
pub struct WorkspaceBinding {
    workspace: Workspace,
}

impl Default for WorkspaceBinding {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl WorkspaceBinding {
    /// Creates an empty workspace bridge.
    #[wasm_bindgen(constructor)]
    pub fn new() -> WorkspaceBinding {
        WorkspaceBinding {
            workspace: Workspace::new(),
        }
    }

    /// The full workspace snapshot without mutating anything.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn snapshot(&self) -> JsValue {
        let view = self.workspace.state();
        workspace_snapshot(&view, &TabEffect::None, None)
    }

    /// Opens a new empty window at the end of the strip and activates it.
    ///
    /// Returns `noop: "id_space_exhausted"` without mutating state if the
    /// workspace's `next_id` counter is at or above `u32::MAX` (ADR-029).
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn new_window(&mut self) -> JsValue {
        if self.workspace.next_id() >= u64::from(u32::MAX) {
            let view = self.workspace.state();
            return workspace_snapshot(&view, &TabEffect::None, Some("id_space_exhausted"));
        }
        self.handle(WorkspaceEvent::NewWindow)
    }

    /// Closes the addressed window and applies the close-activation policy.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn close_window(&mut self, window: u32) -> JsValue {
        self.handle(WorkspaceEvent::CloseWindow(u64::from(window)))
    }

    /// Makes the addressed window active without triggering any loads.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn activate_window(&mut self, window: u32) -> JsValue {
        self.handle(WorkspaceEvent::ActivateWindow(u64::from(window)))
    }

    /// Repositions the addressed window to `to_index` (0-based) without
    /// changing IDs or activation (ADR-018, ADR-025).
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn move_window(&mut self, window: u32, to_index: usize) -> JsValue {
        self.handle(WorkspaceEvent::MoveWindow(u64::from(window), to_index))
    }

    /// Appends a new tab to `window`, activates it, and optionally starts
    /// navigating it to `initial`.
    ///
    /// Returns `noop: "id_space_exhausted"` without mutating state if that
    /// window's container `next_id` counter is at or above `u32::MAX`
    /// (ADR-029). Unknown windows still report `noop: "unknown_window"`.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_new_tab(&mut self, window: u32, initial: Option<String>) -> JsValue {
        if let Some(next_id) = self.workspace.container_next_id(u64::from(window)) {
            if next_id >= u64::from(u32::MAX) {
                let view = self.workspace.state();
                return workspace_snapshot(&view, &TabEffect::None, Some("id_space_exhausted"));
            }
        }
        self.route(u64::from(window), ContainerEvent::NewTab(initial))
    }

    /// Closes `tab` inside `window` and updates active tab selection.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_close_tab(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(u64::from(window), ContainerEvent::CloseTab(u64::from(tab)))
    }

    /// Activates `tab` inside `window` without reloading it.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_activate_tab(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(u64::from(window), ContainerEvent::Activate(u64::from(tab)))
    }

    /// Starts a pending navigation for `tab` inside `window` to `url`.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_navigate(&mut self, window: u32, tab: u32, url: &str) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Navigate(url.to_owned())),
        )
    }

    /// Reports that the active pending load for `tab` committed.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_commit(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Commit),
        )
    }

    /// Reports that the active pending load for `tab` failed.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_fail(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Fail),
        )
    }

    /// Reports that the active pending load for `tab` was cancelled.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_stop(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Stop),
        )
    }

    /// Steps one entry backward in `tab`'s session history.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_back(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Back),
        )
    }

    /// Steps one entry forward in `tab`'s session history.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_forward(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Forward),
        )
    }

    /// Re-emits the current committed entry of `tab` as a pending reload.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_reload(&mut self, window: u32, tab: u32) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::Reload),
        )
    }

    /// Repositions `tab` inside `window` to `to_index` (0-based).
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_move_tab(&mut self, window: u32, tab: u32, to_index: usize) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::MoveTab(u64::from(tab), to_index),
        )
    }

    /// Reports or clears the page title for `tab`'s current or pending entry.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_set_title(&mut self, window: u32, tab: u32, title: Option<String>) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::SetTitle(u64::from(tab), title),
        )
    }

    /// Reports or clears the favicon reference for `tab`'s current or pending entry.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_set_favicon(
        &mut self,
        window: u32,
        tab: u32,
        favicon: Option<String>,
    ) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::SetFavicon(u64::from(tab), favicon),
        )
    }

    /// Replaces only the URL of the current committed entry for `tab` inside
    /// `window` (for example after a redirect, ADR-029). Valid only in `Active`.
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_replace_url(&mut self, window: u32, tab: u32, url: &str) -> JsValue {
        self.route(
            u64::from(window),
            ContainerEvent::Tab(u64::from(tab), TabEvent::ReplaceUrl(url.to_owned())),
        )
    }

    /// Read-only view of `tab`'s committed history (oldest first) and cursor
    /// (ADR-029).
    ///
    /// Throws a JS `Error` with message `"unknown_window"` or `"unknown_tab"`
    /// when the addressed window or tab does not exist.
    #[wasm_bindgen(unchecked_return_type = "TabHistory")]
    pub fn container_history(&self, window: u32, tab: u32) -> Result<JsValue, JsValue> {
        match self
            .workspace
            .tab_history(u64::from(window), u64::from(tab))
        {
            Ok(history) => Ok(tab_history_object(&history)),
            Err(error) => Err(js_error(error.as_str())),
        }
    }

    /// The M6 session text of the addressed window's container.
    ///
    /// Throws a JS `Error` with message `"unknown_window"` when the window does
    /// not exist (ADR-025).
    pub fn container_session_text(&self, window: u32) -> Result<String, JsValue> {
        match self.workspace.container_session_text(u64::from(window)) {
            Some(text) => Ok(text),
            None => Err(js_error("unknown_window")),
        }
    }

    /// Restores the addressed window's container from M6 session text.
    ///
    /// Throws a JS `Error` with message `"unknown_window"`,
    /// `"malformed_session"`, or `"id_out_of_range"` (when any tab id or
    /// counter exceeds the `u32` JS bridge bound) without mutating state
    /// (ADR-025).
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn container_set_session_text(
        &mut self,
        window: u32,
        text: &str,
    ) -> Result<JsValue, JsValue> {
        if self
            .workspace
            .container_session_text(u64::from(window))
            .is_none()
        {
            return Err(js_error("unknown_window"));
        }
        let parsed =
            TabContainer::from_session_text(text).map_err(|_| js_error("malformed_session"))?;
        if !fits_u32_counter(parsed.next_id()) {
            return Err(js_error("id_out_of_range"));
        }
        match self
            .workspace
            .set_container_session_text(u64::from(window), text)
        {
            Ok(()) => Ok(self.snapshot()),
            Err(error) => Err(js_error(error.as_str())),
        }
    }

    /// The agent observation text (ADR-019, amended by ADR-024 and ADR-028): a
    /// deterministic, compact, token-efficient projection of the workspace for
    /// LLM prompts.
    pub fn observe_text(&self) -> String {
        self.workspace.observe_text()
    }

    /// The ADR-012 session text of the whole workspace.
    pub fn workspace_session_text(&self) -> String {
        self.workspace.to_workspace_text()
    }

    /// Replaces the whole workspace from ADR-012 session text — window ids,
    /// tab ids, and both id counters come from the text.
    ///
    /// Throws a JS `Error` with message `"malformed_workspace"` or
    /// `"id_out_of_range"` (when any window/tab id or counter exceeds the
    /// `u32` JS bridge bound) without mutating state (ADR-025).
    #[wasm_bindgen(unchecked_return_type = "WorkspaceSnapshot")]
    pub fn workspace_set_session_text(&mut self, text: &str) -> Result<JsValue, JsValue> {
        let workspace =
            Workspace::from_workspace_text(text).map_err(|error| js_error(error.as_str()))?;
        if !fits_u32_counter(workspace.next_id())
            || !fits_u32_counter(workspace.max_container_next_id())
        {
            return Err(js_error("id_out_of_range"));
        }
        self.workspace = workspace;
        Ok(self.snapshot())
    }

    fn handle(&mut self, event: WorkspaceEvent) -> JsValue {
        let outcome = self.workspace.handle(event);
        workspace_snapshot(
            &outcome.view,
            &outcome.effect,
            outcome.noop.map(|reason| reason.as_str()),
        )
    }

    fn route(&mut self, window: u64, event: ContainerEvent) -> JsValue {
        let outcome = self
            .workspace
            .handle(WorkspaceEvent::Container(window, event));
        // The surfaced no-op reason is the innermost one that explains the
        // non-transition: tab machine, then container, then workspace.
        let noop = outcome.noop.map(|reason| reason.as_str()).or_else(|| {
            let container = outcome.container_outcome.as_ref()?;
            container.noop.map(|reason| reason.as_str()).or_else(|| {
                container
                    .tab_outcome
                    .as_ref()?
                    .noop
                    .map(|reason| reason.as_str())
            })
        });
        workspace_snapshot(&outcome.view, &outcome.effect, noop)
    }
}
