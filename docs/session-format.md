# Session and Observation Text Formats

This document consolidates the deterministic, line-oriented text formats
emitted and parsed by `browser-core`:

1. **Container session format v2** (`TabContainer::to_session_text` / `from_session_text`) — ADR-009, ADR-014, ADR-015, ADR-022, ADR-023.
2. **Workspace session format v1** (`Workspace::to_workspace_text` / `from_workspace_text`) — ADR-012, ADR-023.
3. **Agent observation text** (`Workspace::observe_text`) — ADR-019, ADR-024, ADR-028.

All parsers are pure and total: malformed input yields `SessionParseError` or
`WorkspaceParseError` (`Display` + `std::error::Error`), never a panic or
untrusted pre-allocation.

---

## 1. Container Session Format (`v2`)

Lines are `\n`-terminated (a single trailing `\n` is stripped on parse). Fields
within a line are `\t`-delimited.

### Grammar

```text
browser-core-session<TAB>2
header<TAB><tab_count><TAB><next_id><TAB><active_tab_id | ->
tab<TAB><id><TAB><cursor | -><TAB><pending><TAB><entry_0><TAB>...
```

- **Magic:** `browser-core-session\t2` (writers always emit v2).
- **Header:**
  - `tab_count`: `usize` matching the exact number of following `tab` lines. Never pre-allocated from the header count.
  - `next_id`: `u64 >= 1`, strictly greater than every tab `id`.
  - `active_tab_id`: `u64` matching one of the tab lines, or `-` when `tab_count == 0`.
- **Tab line (`tab\t<id>\t<cursor>\t<pending>[\t<entry>…]`):**
  - `id`: `u64 >= 1`, unique across the container, `< next_id`.
  - `cursor`: `usize` index into entries (`0..entries.len()`), or `-` iff `entries` is empty (`cursor.is_some() == !entries.is_empty()`).
  - `pending`:
    - `-` — no pending load
    - `reload` — pending reload of `entries[cursor]` (requires `cursor.is_some()`)
    - `fresh:<url>[~<title>[~<favicon>]]` — pending fresh navigation; empty segments read as `None` (ADR-022)
  - `entry`: `<url>[~<title>[~<favicon>]]` — trailing absent segments omitted; favicon without title uses `url~~favicon`.

### Field escaping

Each URL, title, and favicon segment escapes:

| Raw character | Escaped sequence |
|---|---|
| `\` | `\\` |
| `\t` | `\t` |
| `\r` | `\r` |
| `\n` | `\n` |
| `~` | `\~` |

Any unknown escape sequence (e.g. `\q`) or trailing bare `\` is rejected with
`SessionParseError`. Empty title/favicon segments always read as `None`
(empty ≡ absent, ADR-022).

### Legacy `v1` reader compatibility

Readers also accept `browser-core-session\t1`:

```text
browser-core-session<TAB>1
header<TAB><tab_count><TAB><next_id><TAB><active_tab_id | ->
tab<TAB><id><TAB><- | t:<escaped_title>><TAB><cursor | -><TAB><pending>[\t<escaped_url>…]
```

- A non-empty `t:<title>` payload maps onto `entries[cursor].title` (or is dropped if the tab has no entries). An empty `t:` payload reads as `None` (ADR-022).
- Re-serializing a restored v1 container emits canonical v2.

---

## 2. Workspace Session Format (`v1`)

Wraps zero or more container blocks verbatim in a thin window envelope:

```text
browser-core-workspace<TAB>1
header<TAB><window_count><TAB><next_id><TAB><active_window_id | ->
window<TAB><window_id>
<embedded container session block (v1 or v2)>
...
```

### Validation invariants

- `window_count` matches the exact number of `window` blocks; no pre-allocation is performed from header counts.
- `next_id`: `u64 >= 1`, strictly greater than every `window_id`.
- `window_id`: `u64 >= 1`, unique across the workspace, `< next_id`.
- `active_window_id`: matches one of the window IDs, or `-` iff `window_count == 0`.
- Each embedded container block's `tab_count` is bounded with `checked_add` and parsed directly from the line slice without re-joining.
- Trailing lines after the declared `window_count` blocks are rejected.

### JS/WASM bridge bound (ADR-025)

`WorkspaceBinding::workspace_set_session_text` and
`WorkspaceBinding::container_set_session_text` additionally require every
workspace and container `next_id` counter to fit within `u32::MAX`
(`4_294_967_295`), throwing `Error("id_out_of_range")` without mutating state
otherwise.

---

## 3. Agent Observation Text (`Workspace::observe_text`)

A deterministic, compact, single-line-safe projection designed for LLM prompts
(ADR-019, amended by ADR-024 and ADR-028):

```text
workspace windows=2 active=1
window 1 [active]
  tab 1 active url=https://a.test/ title="Example Domain" favicon="https://a.test/icon.ico" actions=reload,navigate [active]
window 2
  tab 1 loading url=https://b.test/ pending=https://c.test/ actions=navigate,stop [active]
```

### Guarantees

- **Line framing:** Always emits exactly `1 + windows.len() + total_tabs` lines.
  - Titles and favicons are double-quoted with `"`, `\`, `\n`, `\r`, `\t`, and all other Unicode control characters (`\u{XX}`) escaped.
  - `url=` and `pending=` are emitted verbatim when printable and whitespace-free; `\`, whitespace, and control characters are escaped (`\\`, `\n`, `\r`, `\t`, `\u{XX}`) so untrusted targets can never inject lines or split tokens.
- **Active markers:** The active window carries trailing ` [active]`, and the active tab within each window carries trailing ` [active]`.
- **Phase-accurate agent-owned `actions=` (ADR-024, ADR-028):** Emitted in fixed order, containing only agent-owned actions (host-reported engine outcomes `commit`, `fail`, `set_title`, and `set_favicon` are never advertised):
  - `Active`: `[back,][forward,]reload,navigate` (`back`/`forward` included only when `can_back`/`can_forward` is true).
  - `Loading`: `navigate,stop` (`back`/`forward` omitted because `TabMachine::step_history` rejects them while loading).
  - `Empty`: `navigate`.
