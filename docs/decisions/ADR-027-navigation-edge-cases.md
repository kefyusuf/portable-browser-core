# ADR-027 — Navigation classification edge-case rulings

**Status:** Accepted (issue #36, amending ADR-004).

## Context

Review of `resolve_navigation(&str)` (`crates/browser-core/src/navigation.rs`) identified four real-world edge cases left ambiguous or asymmetric under ADR-004:

1. Multi-word prose queries starting with `<word>: <text>` (e.g. `"error: connection refused"`) were rejected as `UnsupportedScheme`.
2. Bare bracketed IPv6 literals (e.g. `[::1]`, `[::1]:8080/health`) fell through to `Search` instead of resolving like `localhost` and dotted-quad IPv4 literals.
3. Bare non-ASCII internationalized domain names (e.g. `münchen.de`) fell through to `Search` while explicit `https://münchen.de` normalized to Punycode.
4. Outer ASCII control bytes (`"https://example.com\n"`, `"\thttps://example.com"`) were silently trimmed by `raw.trim()` before the embedded control-byte guard ran.

## Decision

- **Multi-word prose colon queries search; compact and known prohibited schemes reject.**
  When `input` splits on the first `:` as `(prefix, rest)` with a valid RFC 3986 scheme token `prefix`:
  - If `rest` does **not** begin with ASCII whitespace (e.g. `rust:tips`, `about:blank`, `data:text/plain,hello world`), classify as `Rejection(UnsupportedScheme)` (preserving ADR-004).
  - If `rest` begins with ASCII whitespace, reject as `UnsupportedScheme` when `prefix` matches a known prohibited scheme (`javascript`, `vbscript`, `data`, `file`, `blob`, `about`, `mailto`, `ftp`, `ws`, `wss`, `chrome`, `edge`, `view-source`, case-insensitive); otherwise classify as `Search` (e.g. `"error: connection refused"`).
- **Bare bracketed IPv6 literals infer `http://`.**
  `looks_like_bare_host` recognizes bracketed IPv6 authorities (`[addr]` or `[addr]:port`, without `@` userinfo) and prefixes them with `http://` (matching `localhost` and dotted-quad IPv4), delegating full IPv6 and port validation to `url::Url::parse`. Invalid ports (e.g. `[::1]:99999`) fail closed as `Rejection(InvalidUrl)`.
- **Bare IDN stays `Search` (explicit decision).**
  Scheme-less host inference remains ASCII-only so the core never silently upgrades Unicode homograph/confusable strings to `https://` without a host-owned IDN display/security policy. Explicit `http(s)://` IDNs continue to normalize via `url` (IDNA/Punycode).
- **All ASCII control bytes (outer or embedded) fail closed.**
  `resolve_navigation` checks `raw.bytes().any(|b| b.is_ascii_control())` **before** trimming outer whitespace. Ordinary spaces remain trimmable (`"  https://example.com/  "` → `Url`, `"   "` → `EmptyInput`), while leading/trailing `\n`, `\r`, `\t`, or other C0/DEL bytes fail closed as `Rejection(InvalidUrl)`.

## Explicitly out of scope

Bare non-ASCII IDN inference, host-side punycode rendering policy, and search-engine URL construction.
