// R1.c: native-terminal production command surface.
//
// The 12-command production interface locked between workstreams R/J/O
// (the Phase-0 debug command aliases it replaced were deleted in P7a).
// The JS bridge (`src/lib/native-term-bridge.ts`) wires these 1:1.
//
// Frame conventions (locked Phase 0):
//   - create/resize rect: WINDOW-CLIENT coords (raw getBoundingClientRect()).
//   - set_region holes:   PANE-LOCAL coords (overlay.x - pane.x, etc).
//   - dpr: window.devicePixelRatio at the call site.

pub mod events;
pub mod parser_bridge;
pub mod pty_route;
pub mod key_encoding;
pub mod registry;
pub mod region;
pub mod renderer;
pub mod window;

use serde::{Deserialize, Serialize};
use window::{
    CreateOpts, DebugStats, NativeTermWindow, PlatformWindow, Rect, RenderOpts, TerminalTheme,
};

use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags as CellFlags;
use alacritty_terminal::vte::ansi::{ClearMode, Handler};

#[derive(Serialize, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct ProposedDimensions {
    pub cols: u32,
    pub rows: u32,
}

#[tauri::command]
pub fn native_term_create(app: tauri::AppHandle, opts: CreateOpts) -> Result<u32, String> {
    // Startup profiling (see the Renderer::new breakdown for the inner split).
    // This whole command is synchronous, so its duration IS the Rust half of
    // the "open a pane" latency.
    let t_start = std::time::Instant::now();
    let parent = registry::parent_hwnd()
        .ok_or_else(|| "native_term: parent HWND not captured yet".to_string())?;
    // PlatformWindow::new stays minimal (rect+dpr only); every other
    // CreateOpts field is applied through the same mutators the hot-swap
    // commands use, so create and hot-swap can never drift apart.
    let mut win = PlatformWindow::new(parent, opts.rect, opts.dpr, opts.shared_gpu)?;
    let t_window = t_start.elapsed();
    // O2-B: hand the AppHandle to PlatformWindow so the wnd_proc can emit
    // per-pane events (ime_composition, r_button, mouse_passthrough).
    win.set_app_handle(app);
    // P7a: record the scrollback limit BEFORE any attach_pty — the parser
    // bridge reads it when spawning the alacritty Term (scrolling_history).
    win.set_scrollback(opts.scrollback);
    // Failures are non-fatal (the pane still works on renderer defaults) but
    // MUST be logged — set_theme is genuinely fallible (a hand-edited theme
    // file with a malformed hex string), and the pre-P7a JS post-create
    // pushes logged their rejections; a silent `let _ =` here would leave a
    // wrong-colored pane with no diagnostic anywhere.
    if let Err(e) = win.set_theme(&opts.theme) {
        eprintln!("[native_term] create: set_theme failed: {e}");
    }
    if let Err(e) = win.set_font(&opts.font.family, opts.font.size_px) {
        eprintln!("[native_term] create: set_font failed: {e}");
    }
    // AFTER set_font: a line-height scale re-derives the cell metrics from the
    // font that is already in place.
    if let Err(e) = win.set_render_opts(opts.render_opts) {
        eprintln!("[native_term] create: set_render_opts failed: {e}");
    }
    if let Err(e) = win.set_cursor_style(&opts.cursor_style, opts.cursor_blink) {
        eprintln!("[native_term] create: set_cursor_style failed: {e}");
    }
    // P2a: seed the focus flag from CreateOpts (P7a: JS sends the live
    // `isActive && appWindowFocused` value at create time); the JS focus
    // effect re-asserts it via `native_term_set_focused` on any change.
    if let Err(e) = win.set_focused(opts.focused) {
        eprintln!("[native_term] create: set_focused failed: {e}");
    }
    let id = registry::alloc_id();
    win.set_term_id(id);
    registry::insert(id, Box::new(win));
    // window = HWND + the whole Renderer (wgpu init, see its own line);
    // setup = theme/font/cursor/focus, which re-derive glyph metrics.
    let total = t_start.elapsed();
    let line = format!(
        "[native_term] create id={id} requested={} {:.1}ms = window+renderer {:.1} + setup {:.1}",
        if opts.shared_gpu { "shared" } else { "per-pane" },
        total.as_secs_f32() * 1000.0,
        t_window.as_secs_f32() * 1000.0,
        (total - t_window).as_secs_f32() * 1000.0,
    );
    // Both sinks on purpose: stderr for whoever is watching the dev console,
    // and the shared dlog file so the timings can be read back afterwards
    // without anyone having to copy them out of a terminal.
    eprintln!("{line}");
    crate::debug_log::dlog(&line);
    Ok(id)
}

#[tauri::command]
pub fn native_term_destroy(id: u32) -> Result<(), String> {
    match registry::take(id) {
        Some(w) => w.destroy(),
        None => Err(format!("native_term: id {id} not found")),
    }
}

/// Main-window minimize fan-out — called from the win32_border subclass on the
/// SIZE_MINIMIZED transition (NOT a Tauri command; there is no JS hop, the
/// whole path must work while the webview is throttled). Windows retains
/// per-thread keyboard focus across a minimize, so the focused pane never gets
/// WM_KILLFOCUS and a DECSET-1004 CLI (Claude Code) keeps believing the
/// terminal is focused — and skips the notification escape MADE's toasts and
/// sounds are built on. Each pane re-checks focus + 1004 on its own thread.
pub fn main_window_minimized() {
    registry::for_each(|w| {
        let _ = w.main_window_minimized();
    });
}

/// Destroy every native term in the registry. Returns how many were reaped.
///
/// Called ONCE per page load, before the first `native_term_create` (the JS
/// side orders it — see `ensureFreshSession` in native-term-bridge.ts).
///
/// Why this has to exist: the registry is process-wide and outlives the
/// webview, but every window in it is owned by a React effect. A page reload
/// (F5, devtools reload, a Vite full reload in dev) throws that JS away
/// WITHOUT running any cleanup, so the previous page's HWNDs survive —
/// visible, parented to the main window, still painting their last frame.
/// They hide behind the new page's panes (create/show re-assert z-order) until
/// something moves those panes, e.g. opening the settings sidebar, and then a
/// dead pane "appears" out of nowhere (user-reported 2026-07-26). Restarting
/// the app cleared it because that restarts this process.
///
/// A live page never calls this after boot, so it cannot reap a pane in use.
#[tauri::command]
pub fn native_term_reap_all() -> Result<usize, String> {
    // Lock is dropped inside take_all before any destroy() runs.
    let orphans = registry::take_all();
    let n = orphans.len();
    for w in orphans {
        // One bad teardown must not strand the rest — log and keep going.
        if let Err(e) = w.destroy() {
            eprintln!("[native_term] reap: destroy failed: {e}");
        }
    }
    if n > 0 {
        eprintln!("[native_term] reaped {n} orphaned pane(s) from a previous page load");
    }
    Ok(n)
}

/// Which GPU backend and adapter the native panes are actually using.
/// `None` until the first native pane exists — the real adapter is only created
/// once there is a surface to validate it against.
#[tauri::command]
pub fn native_term_gpu_info() -> Option<renderer::gpu::GpuInfo> {
    renderer::gpu::adapter_info()
}

#[tauri::command]
pub fn native_term_show(id: u32) -> Result<(), String> {
    registry::with_window(id, |w| w.show())
}

#[tauri::command]
pub fn native_term_hide(id: u32) -> Result<(), String> {
    registry::with_window(id, |w| w.hide())
}

#[tauri::command]
pub fn native_term_resize(id: u32, rect: Rect, dpr: f32) -> Result<(), String> {
    registry::with_window(id, |w| w.resize(rect, dpr))
}

#[tauri::command]
pub fn native_term_set_region(id: u32, holes: Vec<Rect>) -> Result<(), String> {
    // DPR omitted from wire format (locked with O); win32 reads cached last_dpr.
    registry::with_window(id, |w| w.set_region(&holes, 0.0))
}

/// P4a/D3: one entry of the batched `native_term_frame_sync` command.
/// `rect` + `dpr` together request the same work as `native_term_resize`;
/// `holes` requests the same work as `native_term_set_region`. Any
/// combination may be present on one entry.
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FrameSyncEntry {
    pub id: u32,
    pub rect: Option<Rect>,
    pub dpr: Option<f32>,
    pub holes: Option<Vec<Rect>>,
}

/// P4a/D3: batched per-frame geometry sync. One invoke carries every pane's
/// rect/dpr move and/or hole-region update for a layout frame. The window
/// moves are applied in ONE BeginDeferWindowPos/EndDeferWindowPos
/// transaction so panes flanking a splitter reposition atomically — no
/// transient gap/overlap shear between two sequential `native_term_resize`
/// invokes. Entries are processed INDEPENDENTLY: a bad id or a failed
/// sub-operation is collected and logged, never aborts the rest, and the
/// command returns Ok even with partial failures.
#[tauri::command]
pub fn native_term_frame_sync(entries: Vec<FrameSyncEntry>) -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();

    // --- Phase 1: window moves, batched. --------------------------------
    // Collect the well-formed (id, rect, dpr) moves up front; a
    // half-specified entry (rect without dpr or vice versa) is a per-entry
    // error, not an abort.
    let mut moves: Vec<(u32, Rect, f32)> = Vec::new();
    for e in &entries {
        match (e.rect, e.dpr) {
            (Some(rect), Some(dpr)) => moves.push((e.id, rect, dpr)),
            (Some(_), None) | (None, Some(_)) => errors.push(format!(
                "id {}: rect and dpr must be sent together",
                e.id
            )),
            (None, None) => {}
        }
    }

    if !moves.is_empty() {
        // 0 = batching unavailable (BeginDeferWindowPos failed, or a
        // non-Windows stub) → the fallback below applies moves plainly.
        let started = window::begin_move_batch(moves.len());
        let mut batch = started;
        if batch != 0 {
            for (id, rect, dpr) in &moves {
                // with_window only fails on an unknown id — the closure never
                // ran, the transaction handle is untouched, and remaining
                // entries still batch. INSIDE the closure the Win32 HDWP
                // contract applies: once DeferWindowPos fails, the handle is
                // DEAD and must never be passed to another DeferWindowPos or
                // EndDeferWindowPos. resize_deferred reports that as either
                // Ok(0) (defer failed, its immediate SetWindowPos fallback
                // landed) or Err (defer failed AND the fallback failed) — so
                // on Err the batch is killed too instead of keeping the
                // pre-call (now invalid) handle. Once batch is 0, remaining
                // moves apply immediately inside resize_deferred, the commit
                // below no-ops, and the fallback pass re-applies every move
                // plainly.
                let res = registry::with_window(*id, |w| {
                    match w.resize_deferred(*rect, *dpr, batch) {
                        Ok(next) => {
                            batch = next;
                            Ok(())
                        }
                        Err(e) => {
                            batch = 0;
                            Err(e)
                        }
                    }
                });
                if let Err(e) = res {
                    errors.push(format!("id {id}: {e}"));
                }
            }
        }
        // Commit: every deferred move applies atomically here. Each moved
        // window's WM_SIZE (surface reconfigure + synchronous repaint)
        // fires inside this call, on this thread — deliberately OUTSIDE the
        // registry lock (WM_SIZE only touches ChildState, but keeping the
        // lock window tight costs nothing). end_move_batch(0) is a no-op Ok.
        let end_result = window::end_move_batch(batch);
        let end_failed = end_result.is_err();
        if let Err(e) = end_result {
            errors.push(format!("commit: {e}"));
        }
        // Fallback: batching never started, the transaction died mid-loop
        // (a DeferWindowPos failure abandoned the HDWP → batch flipped to 0;
        // the failing entry TRIED to apply itself immediately — that can
        // itself fail — and entries deferred BEFORE the death were dropped
        // with the dead handle), or the commit failed. Re-apply EVERY move
        // via the plain path — idempotent: a move that already landed
        // re-lands on identical geometry (cheap no-op).
        if started == 0 || batch == 0 || end_failed {
            for (id, rect, dpr) in &moves {
                if let Err(e) = registry::with_window(*id, |w| w.resize(*rect, *dpr)) {
                    errors.push(format!("id {id}: plain resize: {e}"));
                }
            }
        }
    }

    // --- Phase 2: hole regions, AFTER the moves so set_region reads the
    // pane_px this frame's prepare_move just stamped (static-canvas: the
    // region is built from pane_px + the stored holes, never from the window
    // client rect). Same wire semantics as native_term_set_region
    // (dpr omitted → cached last_dpr).
    for e in &entries {
        if let Some(holes) = &e.holes {
            if let Err(err) = registry::with_window(e.id, |w| w.set_region(holes, 0.0)) {
                errors.push(format!("id {}: set_region: {err}", e.id));
            }
        }
    }

    // Partial failures are logged, never propagated — one stale/destroyed
    // pane id in a batch must not fail the frame for the healthy panes.
    if !errors.is_empty() {
        eprintln!(
            "[native_term] frame_sync partial failures: {}",
            errors.join("; ")
        );
    }
    Ok(())
}

#[tauri::command]
pub fn native_term_attach_pty(
    id: u32,
    pty_id: u32,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    registry::with_window(id, |w| {
        w.attach_pty(id, pty_id, cols as usize, rows as usize)
    })
}

#[tauri::command]
pub fn native_term_detach_pty(id: u32) -> Result<(), String> {
    registry::with_window(id, |w| w.detach_pty())
}

#[tauri::command]
pub fn native_term_propose_dimensions(
    id: u32,
    width_px: u32,
    height_px: u32,
) -> Result<ProposedDimensions, String> {
    // The trait's propose_dimensions is &self (read-only); we can't use
    // with_window which gives &mut. Snapshot the lookup ourselves.
    let mut out = ProposedDimensions { cols: 20, rows: 1 };
    registry::with_window(id, |w| {
        let (cols, rows) = w.propose_dimensions(width_px, height_px);
        out = ProposedDimensions { cols, rows };
        Ok(())
    })?;
    Ok(out)
}

#[tauri::command]
pub fn native_term_set_theme(id: u32, theme: TerminalTheme) -> Result<(), String> {
    registry::with_window(id, |w| w.set_theme(&theme))
}

#[tauri::command]
pub fn native_term_set_font(
    id: u32,
    family: String,
    size_px: f32,
) -> Result<(), String> {
    registry::with_window(id, |w| w.set_font(&family, size_px))
}

/// Hot-swap the rendering tunables (bold-is-bright, minimum contrast, dim
/// strength, block-cursor alpha, line-height scale). Every omitted field means
/// "leave this at the built-in default", which is the pre-settings behavior —
/// see `window::RenderOpts`. A line-height change reflows the pane, so this
/// runs the same propose/commit/PTY-resize chain as a font-size change.
#[tauri::command]
pub fn native_term_set_render_opts(id: u32, opts: RenderOpts) -> Result<(), String> {
    registry::with_window(id, |w| w.set_render_opts(opts))
}

/// Monospaced families the renderer can actually shape with, for the font
/// picker. Read straight out of the SHARED FontSystem's fontdb (building
/// another would cost the 60-76ms system-font parse that `renderer/fonts.rs`
/// exists to avoid) — so the list is exactly what `set_font` will resolve.
/// "Hack" is pinned first as the bundled default, "Geist Mono" second when the
/// machine has it, and the rest sort alphabetically.
#[cfg(target_os = "windows")]
#[tauri::command]
pub fn native_term_list_mono_fonts() -> Vec<String> {
    // BTreeSet gives distinct + alphabetical in one pass.
    let mut names: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    {
        let fonts = renderer::fonts::shared();
        let fs = fonts.lock().expect("fonts: shared FontSystem poisoned");
        for face in fs.db().faces() {
            if !face.monospaced {
                continue;
            }
            // `families` is (name, language) pairs for the same face; the
            // first is the one fontdb matches `Family::Name` against.
            if let Some((name, _)) = face.families.first() {
                if !name.trim().is_empty() {
                    names.insert(name.clone());
                }
            }
        }
    }
    // Hack is embedded, so it is always present — insert defensively anyway so
    // the picker can never come back without the default.
    names.insert("Hack".to_string());
    let pinned = ["Hack", "Geist Mono"];
    let mut out: Vec<String> = pinned
        .iter()
        .filter(|p| names.contains(**p))
        .map(|p| p.to_string())
        .collect();
    out.extend(
        names
            .into_iter()
            .filter(|n| !pinned.contains(&n.as_str())),
    );
    out
}

/// Non-Windows stub — no native panes exist there yet, so there is no font
/// list to offer.
#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub fn native_term_list_mono_fonts() -> Vec<String> {
    Vec::new()
}

#[tauri::command]
pub fn native_term_set_cursor_style(
    id: u32,
    style: String,
    blink: bool,
) -> Result<(), String> {
    registry::with_window(id, |w| w.set_cursor_style(&style, blink))
}

/// P2a: mark this pane as focused/unfocused. Only the focused pane blinks
/// its cursor (per the cursor_blink setting); unfocused panes draw a static
/// hollow outline. Driven by the JS active-pane effect.
#[tauri::command]
pub fn native_term_set_focused(id: u32, focused: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_focused(focused))
}

/// S12/S13: mirror the JS regex-link hover state onto the pane so
/// WM_SETCURSOR can show the hand cursor while Ctrl is held over a link.
#[tauri::command]
pub fn native_term_set_hover_link(id: u32, active: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_hover_link(active))
}

/// Pull the pane's real glyph metrics (logical px). See the trait note:
/// the first `resized` event can race the JS subscription.
#[tauri::command]
pub fn native_term_get_metrics(id: u32) -> Result<(f32, f32), String> {
    let mut out = (0.0f32, 0.0f32);
    registry::with_window(id, |w| {
        out = w.metrics()?;
        Ok(())
    })?;
    Ok(out)
}

#[tauri::command]
pub fn native_term_set_composer_enabled(id: u32, enabled: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_composer_enabled(enabled))
}

/// N-b copy-on-select: mirror the JS `copyOnSelect` store flag onto the pane
/// so WM_LBUTTONUP knows whether a finalized selection should auto-copy to the
/// clipboard (legacy default false). Pushed from the TerminalPaneNative effect
/// whenever the store value changes.
#[tauri::command]
pub fn native_term_set_copy_on_select(id: u32, copy_on_select: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_copy_on_select(copy_on_select))
}

/// P7b: route Win32 KEYBOARD focus to this pane's HWND — parity with the
/// xterm pane calling `term.focus()` when it becomes the active pane.
/// Distinct from `native_term_set_focused` (cursor VISUAL only). Win32
/// posts WM_APP_FOCUS to the pane's own wnd_proc, which calls SetFocus
/// thread-correctly (a direct SetFocus from a command context is
/// unreliable cross-thread); the trait default is a no-op Ok for the
/// macOS/Linux stubs. The JS call site guards hard — active pane + app
/// focused + `document.activeElement === document.body` — so this can
/// never steal focus from composer/search/rename inputs.
#[tauri::command]
pub fn native_term_focus_keyboard(id: u32) -> Result<(), String> {
    registry::with_window(id, |w| w.focus_keyboard())
}

/// Opt a pane into Claude's readline key translations. JS enables it only for
/// Claude panes, whose input layer actually reads readline tokens.
#[tauri::command]
pub fn native_term_set_prompt_nav(id: u32, enabled: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_prompt_nav(enabled))
}

/// Opt a pane into MADE claiming the message-navigation keys. JS enables it for
/// every CLI whose transcript can be walked (Claude, Codex, Antigravity).
#[tauri::command]
pub fn native_term_set_prompt_jump(id: u32, enabled: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_prompt_jump(enabled))
}

/// Context-menu Copy for native panes: selection → OS clipboard, entirely in
/// Rust. The webview cannot do this itself — while the pane HWND owns OS
/// focus, navigator.clipboard rejects with "document is not focused".
#[tauri::command]
pub fn native_term_copy_selection(id: u32) -> Result<(), String> {
    registry::with_window(id, |w| w.copy_selection())
}

/// Context-menu Paste for native panes: clipboard → PTY with the pane's real
/// bracketed-paste state. Same focus rationale as native_term_copy_selection.
#[tauri::command]
pub fn native_term_paste_clipboard(id: u32) -> Result<(), String> {
    registry::with_window(id, |w| w.paste_clipboard())
}

/// Toggle Warp-style velocity acceleration on MADE's own scrollback wheel
/// scrolling. Applies to the local-scroll path only (normal buffer); wheel
/// events forwarded to a mouse-reporting TUI stay raw.
#[tauri::command]
pub fn native_term_set_wheel_acceleration(id: u32, enabled: bool) -> Result<(), String> {
    registry::with_window(id, |w| w.set_wheel_acceleration(enabled))
}

/// Drive a fullscreen TUI's own scroller with synthesized wheel events
/// (`notches` signed; positive = up/older). The pane scrollbar uses this so a
/// drag scrolls as smoothly as the physical wheel — page keys move a whole
/// screen and read as "skippy". Returns false if the TUI has no mouse
/// reporting on, so JS can fall back to PgUp/PgDn.
#[tauri::command]
pub fn native_term_tui_scroll(id: u32, notches: i32) -> Result<bool, String> {
    let mut sent = false;
    registry::with_window(id, |w| {
        sent = w.tui_scroll(notches)?;
        Ok(())
    })?;
    Ok(sent)
}

/// Debug-only: inject raw bytes directly into the parser bridge channel for
/// `id`, bypassing the PTY. Used by the `#native-spike` page to verify SGR
/// color rendering without depending on shell behavior (cmd.exe is monochrome
/// by default; PSReadLine may not be loaded). Bytes must contain valid VT
/// sequences for anything visible; the worker thread advances them through
/// alacritty's parser identically to PTY-sourced bytes.
#[tauri::command]
pub fn native_term_debug_inject_bytes(id: u32, bytes: Vec<u8>) -> Result<(), String> {
    let tx = pty_route::sender_for_term(id)
        .ok_or_else(|| format!("native_term: id {id} has no attached parser bridge"))?;
    tx.try_send(bytes)
        .map_err(|e| format!("inject_bytes try_send: {e}"))
}

/// P0 perf instrumentation: snapshot the pane's render counters + cached
/// geometry. Registry-based dispatch like the other per-id commands;
/// `debug_stats` is `&self`, so — mirroring `native_term_propose_dimensions`
/// — we copy the snapshot out of the `with_window` closure.
#[tauri::command]
pub fn native_term_debug_stats(id: u32) -> Result<DebugStats, String> {
    let mut out = DebugStats::default();
    registry::with_window(id, |w| {
        out = w.debug_stats();
        Ok(())
    })?;
    Ok(out)
}

// ===========================================================================
// R3: buffer / scroll / search command surface.
//
// All commands acquire the Term Arc via `NativeTermWindow::term()` while
// holding the registry mutex, then drop the registry guard before locking
// the Term itself — keeps both lock windows short and avoids the
// registry-lock-while-term-locked deadlock direction.
// ===========================================================================

#[derive(Serialize, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct ViewportState {
    pub base_y: i64,
    pub viewport_y: i64,
    pub cursor_y: i64,
    pub length: i64,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchOpts {
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub regex: Option<bool>,
    #[serde(default)]
    pub whole_word: Option<bool>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub total: u32,
    pub active_index: i32,
    /// D-review: alacritty SIGNED grid line of the active match — same
    /// space as `native_term_scroll_to_line`'s abs_line ([-history, screen);
    /// negative = scrollback). Lets JS scroll the active match into view
    /// without reverse-engineering it from rect.y ÷ cell metrics. Only
    /// meaningful when `active_index >= 0`; 0 otherwise.
    pub active_line: i64,
    pub rects: Vec<Rect>,
}

/// Read the Arc<Mutex<Term>> for this id, snapshotting only the Arc out of
/// the registry mutex so the caller can lock the Term independently. Returns
/// an error string if the id is unknown or no PTY is attached.
fn term_arc(
    id: u32,
) -> Result<std::sync::Arc<std::sync::Mutex<alacritty_terminal::term::Term<parser_bridge::TermListener>>>, String> {
    let mut out = None;
    registry::with_window(id, |w| {
        out = w.term();
        Ok(())
    })?;
    out.ok_or_else(|| format!("native_term: id {id} has no attached PTY"))
}

#[tauri::command]
pub fn native_term_get_buffer_lines(
    id: u32,
    start: i64,
    end: i64,
) -> Result<Vec<String>, String> {
    let term = term_arc(id)?;
    let t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    let grid = t.grid();
    let cols = grid.columns();
    let history = grid.history_size() as i64;
    let screen = grid.screen_lines() as i64;
    // Valid alacritty Line range: [-history, screen). Clamp the request
    // rather than erroring — JS callers may speculatively read past the edge.
    let lo = start.max(-history);
    let hi = end.min(screen).max(lo);
    let mut out: Vec<String> = Vec::with_capacity((hi - lo).max(0) as usize);
    for line in lo..hi {
        let mut s = String::with_capacity(cols);
        let row = &grid[Line(line as i32)];
        for c in 0..cols {
            let cell = &row[Column(c)];
            // Replace NUL (uninitialised cells) with a space so trim_end
            // collapses them; non-printables stay as-is so the JS-side
            // search can find ANSI-stripped text consistently.
            let ch = cell.c;
            if ch == '\u{0}' {
                s.push(' ');
            } else {
                s.push(ch);
            }
        }
        let trimmed = s.trim_end_matches(|c: char| c == ' ' || c == '\u{0}');
        out.push(trimmed.to_string());
    }
    Ok(out)
}

#[tauri::command]
pub fn native_term_get_viewport_state(id: u32) -> Result<ViewportState, String> {
    let term = term_arc(id)?;
    let t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    let grid = t.grid();
    let history = grid.history_size() as i64;
    let screen = grid.screen_lines() as i64;
    let display_offset = grid.display_offset() as i64;
    let base_y = -history;
    // P6a: viewport_y is the ABS grid line at the viewport's top edge —
    // 0 when pinned to the live bottom (display_offset == 0), negative
    // while scrolled into history, bottoming out at base_y (= -history) at
    // the top. Same space as `native_term_scroll_to_line`'s abs_line and
    // the `scroll` event's viewportY (the previous `base_y + offset`
    // formula inverted the axis and never matched either consumer).
    let viewport_y = -display_offset;
    let cursor_y = grid.cursor.point.line.0 as i64;
    let length = history + screen;
    Ok(ViewportState {
        base_y,
        viewport_y,
        cursor_y,
        length,
        cols: grid.columns() as u32,
        rows: screen as u32,
    })
}

#[tauri::command]
pub fn native_term_get_selection(id: u32) -> Result<Option<String>, String> {
    let term = term_arc(id)?;
    let t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    Ok(t.selection_to_string())
}

#[tauri::command]
pub fn native_term_scroll_to_bottom(id: u32) -> Result<(), String> {
    let term = term_arc(id)?;
    let mut t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    t.scroll_display(Scroll::Bottom);
    // P3b: repaint is event-driven now (no 16ms pump) — every direct Term
    // mutation must request a redraw. Drop the Term lock BEFORE re-entering
    // the registry (locked ordering: registry → term, never the reverse).
    drop(t);
    registry::with_window(id, |w| {
        w.request_redraw()?;
        // D-review: push the new viewport position to JS. The parser worker
        // only emits `scroll` on byte arrival and JS `isAtBottom` is driven
        // exclusively by scroll events — without this, clicking the
        // jump-to-bottom button on a quiet PTY snaps the view but leaves the
        // button stuck visible until the next byte/wheel event.
        w.emit_scroll_state()
    })
}

#[tauri::command]
pub fn native_term_scroll_to_line(id: u32, abs_line: i64) -> Result<(), String> {
    let term = term_arc(id)?;
    let mut t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    // abs_line uses the same coord space as ViewportState.viewportY:
    //   abs_line ∈ [-history, screen). Bottom of buffer is 0 (display_offset
    //   == 0). Older lines are negative. We translate the JS-side "scroll the
    //   viewport's top edge to this line" semantic into alacritty's
    //   Scroll::Delta(positive = older).
    let grid = t.grid();
    let history = grid.history_size() as i64;
    let current_offset = grid.display_offset() as i64;
    // target_offset = -abs_line. abs_line == -history → offset = history (top).
    // abs_line == 0 → offset = 0 (bottom).
    let target_offset = (-abs_line).clamp(0, history);
    let delta = (target_offset - current_offset) as i32;
    if delta != 0 {
        t.scroll_display(Scroll::Delta(delta));
    }
    // P3b: event-driven repaint (see native_term_scroll_to_bottom). Term
    // lock dropped before the registry re-entry; requested unconditionally —
    // the delta == 0 case takes the renderer's clean-frame early-out.
    drop(t);
    registry::with_window(id, |w| {
        w.request_redraw()?;
        // D-review: emit the coalesced `scroll` for the same reason as
        // scroll_to_bottom — a command-driven jump into history must show
        // the jump-to-bottom button even when the PTY is quiet. Dedups to
        // nothing when the offset didn't change (delta == 0 case).
        w.emit_scroll_state()
    })
}

#[tauri::command]
pub fn native_term_clear(id: u32) -> Result<(), String> {
    let term = term_arc(id)?;
    let mut t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    // ed=3 semantic: clear the visible screen AND drop scrollback. alacritty's
    // Handler trait exposes both via clear_screen(All) + clear_screen(Saved);
    // calling both gives us the full "clear" UX.
    Handler::clear_screen(&mut *t, ClearMode::All);
    Handler::clear_screen(&mut *t, ClearMode::Saved);
    // P3b: event-driven repaint (see native_term_scroll_to_bottom). Term
    // lock dropped before the registry re-entry.
    drop(t);
    registry::with_window(id, |w| w.request_redraw())
}

#[tauri::command]
pub fn native_term_reset(id: u32) -> Result<(), String> {
    let term = term_arc(id)?;
    let mut t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    Handler::reset_state(&mut *t);
    // P3b: event-driven repaint (see native_term_scroll_to_bottom). Term
    // lock dropped before the registry re-entry.
    drop(t);
    registry::with_window(id, |w| w.request_redraw())
}

/// Per-term search cursor. The (query + opts) fingerprint lets us detect
/// "same search as last time" → advance index; "new search" → recompute and
/// reset index.
#[derive(Debug, Clone)]
#[allow(dead_code)]
struct SearchState {
    query: String,
    case_sensitive: bool,
    regex: bool,
    whole_word: bool,
    /// Last active match index. -1 when there are no matches.
    active_index: i32,
    /// Cached total from the most recent scan; informational only — we
    /// recompute on every call so the live grid stays authoritative.
    total: u32,
}

static SEARCH_STATES: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<u32, SearchState>>> =
    std::sync::OnceLock::new();

fn search_states(
) -> &'static std::sync::Mutex<std::collections::HashMap<u32, SearchState>> {
    SEARCH_STATES.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// R3 search — visible-grid scan with regex, whole-word, and direction
/// support. Match storage and direction-aware activeIndex live in a
/// per-term [`SearchState`] held in the module-scoped [`SEARCH_STATES`]
/// map. The map entry is created on the first search call for a term and
/// cleared by `native_term_search_clear` or term destroy (best-effort —
/// the entry leaks until the next search if destroy is not wired through,
/// which is fine: it's a single SearchState per term).
#[tauri::command]
pub fn native_term_search(
    id: u32,
    query: String,
    opts: SearchOpts,
    direction: String,
) -> Result<SearchResult, String> {
    if query.is_empty() {
        // Empty query clears the saved cursor — next non-empty search
        // restarts from the top regardless of prior state.
        search_states().lock().map_err(|_| "search state poisoned".to_string())?.remove(&id);
        return Ok(SearchResult { total: 0, active_index: -1, active_line: 0, rects: Vec::new() });
    }
    let case_sensitive = opts.case_sensitive.unwrap_or(false);
    let use_regex = opts.regex.unwrap_or(false);
    let whole_word = opts.whole_word.unwrap_or(false);
    let forward = !direction.eq_ignore_ascii_case("backward");

    // P1a: per-pane cell metrics snapshotted from the platform window —
    // single source of truth is the renderer's measured advance/line-height
    // (win32 mirrors it on ChildState; the macOS/Linux stubs inherit the
    // trait default). Snapshotted via the registry BEFORE the Term lock
    // below, preserving the lock-ordering rule: never hold the registry
    // lock while locking the Term.
    let mut metrics = (8.4_f32, 17.0_f32);
    registry::with_window(id, |w| {
        metrics = w.cell_metrics();
        Ok(())
    })?;
    let (cell_w, cell_h) = metrics;

    // Build the regex matcher. In literal mode we still funnel through
    // `regex` (with `escape()`) so whole-word handling stays uniform. A
    // compile error in user-supplied regex returns an empty result rather
    // than propagating to JS — frontend treats empty as "no matches".
    let mut pattern = if use_regex { query.clone() } else { regex::escape(&query) };
    if whole_word {
        pattern = format!(r"\b(?:{})\b", pattern);
    }
    let re = match regex::RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .multi_line(false)
        .build()
    {
        Ok(r) => r,
        Err(_) => {
            // Invalid pattern — clear any saved cursor + return empty.
            search_states().lock().map_err(|_| "search state poisoned".to_string())?.remove(&id);
            return Ok(SearchResult { total: 0, active_index: -1, active_line: 0, rects: Vec::new() });
        }
    };

    let term = term_arc(id)?;
    let t = term.lock().map_err(|_| "term mutex poisoned".to_string())?;
    let grid = t.grid();
    let cols = grid.columns();
    let screen = grid.screen_lines() as i32;
    let history = grid.history_size() as i32;

    let mut rects: Vec<Rect> = Vec::new();
    // D-review: signed grid line per match, parallel to `rects`, so the
    // resolved active match can report its line for JS scroll-into-view.
    let mut match_lines: Vec<i64> = Vec::new();
    // Walk the full alacritty Line range — [-history, screen) — so scrollback
    // matches participate in `total` AND get rects emitted.
    //
    // P6a CONTENT-space contract: y = absolute grid line × cell_h — NEGATIVE
    // for history rows, independent of the current display_offset. The JS
    // side round-trips these rects verbatim into
    // `native_term_set_search_highlights` (TerminalPaneNative never
    // interprets y), and the RENDERER translates by display_offset × line_h
    // per frame + clips rows outside the viewport (pipeline.rs search pass).
    // That keeps highlights glued to their text while the user scrolls
    // without re-running the search per wheel tick.
    for line_i in -history..screen {
        let row = &grid[Line(line_i)];
        let mut line_chars: Vec<char> = Vec::with_capacity(cols);
        for c in 0..cols {
            let ch = row[Column(c)].c;
            line_chars.push(if ch == '\u{0}' { ' ' } else { ch });
        }
        let line_str: String = line_chars.iter().collect();
        // Precompute byte→char index for non-ASCII paths.
        let line_ascii = line_str.is_ascii();
        let byte_to_col = |byte_idx: usize| -> usize {
            if line_ascii {
                byte_idx
            } else {
                line_str[..byte_idx].chars().count()
            }
        };
        // Non-overlapping matches via find_iter (regex crate semantic).
        for m in re.find_iter(&line_str) {
            let col_start = byte_to_col(m.start());
            let match_str = m.as_str();
            // Skip zero-width matches (e.g. `^`, `$`, `\b`) — they would
            // emit zero-width rects and break the cursor advance math.
            if match_str.is_empty() {
                continue;
            }
            let match_chars = match_str.chars().count();
            let x = col_start as f32 * cell_w;
            // P6a: content-space y (absolute line × cell_h) — see the
            // contract comment above the loop. NOT display_offset-adjusted.
            let y = line_i as f32 * cell_h;
            // P6b wide chars: the haystack pushes exactly ONE char per cell
            // (see `line_chars` above), so char-index == column holds — a
            // wide char occupies its start column and its spacer cell
            // contributes the ' ' at the next index. When the match's
            // exclusive END column lands on that spacer, the last matched
            // char is a double-width glyph whose ink spans the spacer cell
            // too — extend the rect by one cell so the highlight covers the
            // whole glyph.
            let end_col = col_start + match_chars;
            let wide_tail = end_col < cols
                && row[Column(end_col)]
                    .flags
                    .contains(CellFlags::WIDE_CHAR_SPACER);
            let w = (match_chars + usize::from(wide_tail)) as f32 * cell_w;
            // `active` is resolved by the CALLER: this command reports every
            // match plus `active_index`, and JS flips that one rect before
            // handing the list to `native_term_set_search_highlights`.
            rects.push(Rect { x, y, width: w, height: cell_h, active: false });
            match_lines.push(line_i as i64);
        }
    }
    drop(t);

    let total = rects.len() as u32;
    // Direction-aware activeIndex resolution:
    //   - same (query, opts) as last call → advance ±1 mod total
    //   - different → reset to 0 (forward) or total-1 (backward)
    let active_index = if total == 0 {
        -1
    } else {
        let mut map = search_states().lock().map_err(|_| "search state poisoned".to_string())?;
        let same = map.get(&id).map_or(false, |s| {
            s.query == query
                && s.case_sensitive == case_sensitive
                && s.regex == use_regex
                && s.whole_word == whole_word
        });
        let prev_idx = map.get(&id).map(|s| s.active_index).unwrap_or(-1);
        let next_idx: i32 = if !same || prev_idx < 0 {
            if forward { 0 } else { (total as i32) - 1 }
        } else {
            let n = total as i32;
            // Wrap on both ends.
            let step: i32 = if forward { 1 } else { -1 };
            (((prev_idx + step) % n) + n) % n
        };
        map.insert(
            id,
            SearchState {
                query: query.clone(),
                case_sensitive,
                regex: use_regex,
                whole_word,
                active_index: next_idx,
                total,
            },
        );
        next_idx
    };
    // D-review: signed line of the active match (0 when there is none —
    // JS gates on active_index >= 0 before using it).
    let active_line = if active_index >= 0 {
        match_lines.get(active_index as usize).copied().unwrap_or(0)
    } else {
        0
    };
    Ok(SearchResult { total, active_index, active_line, rects })
}

#[tauri::command]
pub fn native_term_search_clear(id: u32) -> Result<(), String> {
    // Drop the per-term search cursor so the next `native_term_search` call
    // starts fresh (no direction-advance). Rects are recomputed live on
    // every call; the renderer doesn't cache anything.
    if let Ok(mut map) = search_states().lock() {
        map.remove(&id);
    }
    // Also clear the renderer's overlay so previously-highlighted matches
    // disappear immediately. Best-effort: when the id is unknown the
    // registry helper Errs, which we swallow — JS routinely calls clear on
    // panes that may already be torn down.
    let _ = registry::with_window(id, |w| w.clear_search_highlights());
    Ok(())
}

/// Phase 3 search-highlight push. After `native_term_search` resolves, JS
/// calls this with the result rects so the renderer can draw the overlay
/// marks. Decoupling rect storage from the search command keeps the search
/// command pure (no renderer side effect) and lets JS skip the push when it
/// only needs the count (e.g. live regex preview before the user commits).
#[tauri::command]
pub fn native_term_set_search_highlights(id: u32, rects: Vec<Rect>) -> Result<(), String> {
    registry::with_window(id, move |w| w.set_search_highlights(rects))
}

