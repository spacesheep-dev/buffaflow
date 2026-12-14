//! The window: title bar with tabs, the run header, the sidebar (the hosts, whose flows, the runs), the run buffer,
//! the journal, the detail pane, the command line and the status bar ("Run as buffer", PROJ-167's direction 1). Until
//! a host is open, the middle of the window says so: adding a host, "Finding <host>…", the sign-in sheet, or why it
//! can't.
use crate::engine::{Answer, Ask, Engine, Open, Phase, Ready};
use crate::hosts::{self, Host, Hosts, Via};
use crate::keys::Keys;
use crate::model::{self, Buffer, Line, LineKind, RunRow, State};
use crate::remote::Hosted;
use gpui::prelude::*;
use gpui::{
    actions, div, px, rgb, uniform_list, AnyElement, App, ClipboardItem, Context, Div, FocusHandle, FontWeight, KeyDownEvent, MouseButton, Rgba, ScrollStrategy, SharedString, UniformListScrollHandle, Window,
};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::time::Duration;

actions!(buffaflow, [Down, Up, RetryStep, ResetFromHere, FirstFailure, CopyForAgent]);

pub const CONTEXT: &str = "RunBuffer";
pub const FONT: &str = "JetBrains Mono";

// The palette (dark only), from the design's notes.
fn c(hex: u32) -> Rgba {
    rgb(hex)
}
const BUFFER: u32 = 0x101214;
const PANEL: u32 = 0x14171a;
const BAR: u32 = 0x0c0e10;
const STATUS: u32 = 0x171b1f;
const RULE: u32 = 0x23282e;
const TEXT: u32 = 0xd4d8de;
const SECONDARY: u32 = 0x8b939c;
const DIM: u32 = 0x7d858f;
const ACCENT: u32 = 0x74c7b8;
const RED: u32 = 0xf26d6d;
const FAILED_ROW: u32 = 0x2b1518;
const DIAG: u32 = 0x1f1113;
const DIAG_RULE: u32 = 0x5a2329;
const DONE_BAR: u32 = 0x5c6670;
const CURRENT: u32 = 0x1a1f24;

const ROW: f32 = 20.0;
const TIMELINE_W: f32 = 200.0;

fn state_color(s: State) -> u32 {
    match s {
        State::Failed => RED,
        State::Done => SECONDARY,
        State::Running | State::Waiting => TEXT,
        State::Cancelled | State::NotRun => DIM,
    }
}

/// How the window opens a host from the list: what main.rs gives it once.
pub struct Opener {
    pub keys: Arc<dyn Keys>,
    /// "Buffaflow on James's MacBook", as a host names the key it makes.
    pub device: String,
    /// The host given on the command line (its address), with BFDESK_KEY and BFDESK_SCOPE: for that host only.
    pub cli: Option<(String, Option<String>, String)>,
    /// BUFFAFLOW_HOST: runs a folder's steps on retry.
    pub step_host: Option<String>,
    /// How often to ask whether a connect code is confirmed: 2 s.
    pub every: Duration,
}

impl Opener {
    /// A folder opens its runs.sqlite here; a URL is a host, which says itself how to reach it (docs/hosts.md).
    pub fn open(&self, host: &Host) -> Open {
        if host.is_folder() {
            let db = std::path::Path::new(&host.address).join("runs.sqlite");
            if !db.exists() {
                return Open::Fail(format!("no runs.sqlite in {}", hosts::short(&host.address)));
            }
            return Open::Local { db, host: self.step_host.clone() };
        }
        let (key, scope) = match &self.cli {
            Some((address, key, scope)) if *address == host.address => (key.clone(), scope.clone()),
            _ => (None, "me".to_string()),
        };
        Open::Remote(Hosted { url: host.address.clone(), key, scope, keys: self.keys.clone(), device: self.device.clone(), every: self.every })
    }
}

/// The add-a-host card's field: what's typed so far, and why the last try didn't take.
#[derive(Default)]
struct Field {
    text: String,
    error: Option<String>,
}

pub struct RunWindow {
    /// The open host's engine: none until one is picked.
    engine: Option<Engine>,
    opener: Opener,
    hosts: Hosts,
    /// The open host, in the list.
    current: Option<usize>,
    /// The add-a-host card, while it's up.
    adding: Option<Field>,
    field_focus: FocusHandle,
    focus: FocusHandle,
    runs: Vec<RunRow>,
    tabs: Vec<String>,
    run: Option<String>,
    buffer: Option<Buffer>,
    /// What the buffer was made from, kept for Copy for agent.
    source: Option<(buffaflow_core::RunView, Vec<buffaflow_core::json::Value>)>,
    seen: u64,
    cursor: usize,
    journal_scroll: UniformListScrollHandle,
    message: Option<(String, bool)>,
    busy: bool,
    /// The engine thread's phase, as last read.
    phase: Phase,
    /// The sign-in page already opened in the browser, so each code opens once.
    opened: Option<String>,
    /// Bumped when another scope opens: answers asked for before it are dropped.
    generation: u64,
}

impl RunWindow {
    /// The window, opening the host at `open` in the list; none: the add-a-host card when the list is empty.
    pub fn new(opener: Opener, hosts: Hosts, open: Option<usize>, run: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        focus.focus(window);
        let mut me = RunWindow {
            engine: None,
            opener,
            hosts,
            current: None,
            adding: None,
            field_focus: cx.focus_handle(),
            focus,
            runs: vec![],
            tabs: vec![],
            run: None,
            buffer: None,
            source: None,
            seen: 0,
            cursor: 0,
            journal_scroll: UniformListScrollHandle::new(),
            message: None,
            busy: false,
            phase: Phase::NoHost,
            opened: None,
            generation: 0,
        };
        match open {
            Some(i) => me.switch(i, cx),
            None if me.hosts.hosts.is_empty() => me.start_adding(window, cx),
            None => {}
        }
        if let Some(run) = run {
            me.open(run, cx);
        }
        me.poll(cx);
        me
    }

    /// Until the source is open: its phase, every 200 ms, opening a sign-in page in the browser once. Then every
    /// second: the run's journal, and the runs list; a new run file, a retry from the CLI, all show.
    fn poll(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let mut tick = 0u64;
            loop {
                let Ok(ready) = this.update(cx, |this, cx| this.read_phase(cx)) else { break };
                if !ready {
                    cx.background_executor().timer(Duration::from_millis(200)).await;
                    continue;
                }
                let Ok((rx_runs, run, seen, generation)) = this.update(cx, |this, _| ((tick % 3 == 0).then(|| this.ask(Ask::ListRuns)), this.run.clone(), this.seen, this.generation)) else {
                    break;
                };
                if let Some(rx) = rx_runs {
                    let answer = cx.background_executor().spawn(async move { rx.recv().ok() }).await;
                    if this
                        .update(cx, |this, cx| {
                            if this.generation == generation {
                                this.take(answer, cx)
                            }
                        })
                        .is_err()
                    {
                        break;
                    }
                }
                if let Some(run) = run {
                    let Ok(rx) = this.update(cx, |this, _| this.ask(Ask::Load { run, seen })) else { break };
                    let answer = cx.background_executor().spawn(async move { rx.recv().ok() }).await;
                    if this.update(cx, |this, cx| this.take(answer, cx)).is_err() {
                        break;
                    }
                }
                tick += 1;
                cx.background_executor().timer(Duration::from_millis(1000)).await;
            }
        })
        .detach();
    }

    /// The engine's phase into the window; the sign-in page opens in the browser (not for stills). Whether it's ready.
    fn read_phase(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(engine) = &self.engine else { return false };
        let phase = engine.phase();
        if let Phase::SignIn(sheet) = &phase {
            if sheet.ended.is_none() && !sheet.url.is_empty() && self.opened.as_ref() != Some(&sheet.url) {
                self.opened = Some(sheet.url.clone());
                if std::env::var_os("BUFFAFLOW_DESKTOP_QUIET").is_none() {
                    cx.open_url(&sheet.url);
                }
            }
        }
        if phase != self.phase {
            // The list learns the host's own name and how it was reached.
            if let Some(i) = self.current {
                let learnt = match &phase {
                    Phase::Ready(r) => r.via.map(|via| (r.name.clone(), via)),
                    Phase::SignIn(s) => Some((s.host.clone(), Via::Code)),
                    _ => None,
                };
                if let Some((name, via)) = learnt {
                    self.hosts.opened(i, &name, via);
                    self.save_hosts();
                }
            }
            self.phase = phase;
            cx.notify();
        }
        matches!(self.phase, Phase::Ready(_))
    }

    /// Ask the open host's engine. No host: an answer that never comes (the channel's closed).
    fn ask(&self, ask: Ask) -> Receiver<Answer> {
        match &self.engine {
            Some(engine) => engine.ask(ask),
            None => channel().1,
        }
    }

    fn save_hosts(&mut self) {
        if let Err(e) = self.hosts.save() {
            self.message = Some((format!("the hosts list wasn't saved: {e}"), true));
        }
    }

    /// Everything the window shows of a host goes: a new one opens.
    fn clear(&mut self) {
        self.generation += 1;
        self.runs.clear();
        self.tabs.clear();
        self.run = None;
        self.buffer = None;
        self.seen = 0;
        self.cursor = 0;
        self.message = None;
        self.busy = false;
        self.opened = None;
    }

    /// Open the list's host `i` (or open it again): a new engine; the old one's thread ends once nothing asks it.
    fn switch(&mut self, i: usize, cx: &mut Context<Self>) {
        let Some(host) = self.hosts.hosts.get(i) else { return };
        let engine = Engine::start(self.opener.open(host));
        self.clear();
        self.phase = engine.phase();
        self.engine = Some(engine);
        self.current = Some(i);
        self.adding = None;
        cx.notify();
    }

    /// Take a host off the list, and forget its key when no other host on the list is on its site. The open one
    /// goes: the first left opens, or the add-a-host card.
    fn remove_host(&mut self, i: usize, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(origin) = self.hosts.remove(i) {
            self.opener.keys.delete(&origin);
        }
        self.save_hosts();
        match self.current {
            Some(c) if c == i => {
                self.clear();
                self.engine = None;
                self.current = None;
                self.phase = Phase::NoHost;
                if self.hosts.hosts.is_empty() {
                    self.start_adding(window, cx);
                } else {
                    self.switch(0, cx);
                }
            }
            Some(c) if c > i => self.current = Some(c - 1),
            _ => {}
        }
        cx.notify();
    }

    fn start_adding(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.adding = Some(Field::default());
        self.field_focus.focus(window);
        cx.notify();
    }

    /// Back to the open host, when there's one to go back to.
    fn cancel_adding(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.hosts.hosts.is_empty() {
            return;
        }
        self.adding = None;
        self.focus.focus(window);
        cx.notify();
    }

    /// Add what was typed and open it: the host says how to reach it (a connect code, or straight in).
    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(field) = self.adding.as_mut() else { return };
        match self.hosts.add(&field.text) {
            Ok(i) => {
                self.save_hosts();
                self.switch(i, cx);
                self.focus.focus(window);
            }
            Err(e) => field.error = Some(e),
        }
        cx.notify();
    }

    /// The field's keys: typing, ⌫ (⌘⌫ clears), ⌘V pastes a line, ↩ adds, esc cancels.
    fn field_key(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(field) = self.adding.as_mut() else { return };
        let k = &ev.keystroke;
        match k.key.as_str() {
            "enter" => return self.submit(window, cx),
            "escape" => return self.cancel_adding(window, cx),
            "backspace" if k.modifiers.platform || k.modifiers.alt => field.text.clear(),
            "backspace" => {
                field.text.pop();
            }
            "v" if k.modifiers.platform => {
                let pasted = cx.read_from_clipboard().and_then(|c| c.text()).unwrap_or_default();
                field.text.push_str(pasted.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or(""));
            }
            _ if !k.modifiers.platform && !k.modifiers.control => match k.key_char.as_deref().filter(|ch| !ch.chars().any(char::is_control)) {
                Some(ch) => field.text.push_str(ch),
                None => return,
            },
            _ => return,
        }
        field.error = None;
        cx.stop_propagation();
        cx.notify();
    }

    fn ready(&self) -> Option<&Ready> {
        match &self.phase {
            Phase::Ready(r) => Some(r),
            _ => None,
        }
    }

    /// Retry and reset: an owner's (or a runs file's), not a member's.
    fn can_change(&self) -> bool {
        self.ready().is_some_and(|r| r.can_change)
    }

    /// Open another owner's flows: the runs, tabs and buffer start again.
    fn pick_scope(&mut self, scope: String, cx: &mut Context<Self>) {
        if self.ready().is_none_or(|r| r.scope == scope) {
            return;
        }
        self.generation += 1;
        self.runs.clear();
        self.tabs.clear();
        self.run = None;
        self.buffer = None;
        self.seen = 0;
        self.cursor = 0;
        self.message = None;
        let rx = self.ask(Ask::Scope(scope));
        cx.spawn(async move |this, cx| {
            let answer = cx.background_executor().spawn(async move { rx.recv().ok() }).await;
            let _ = this.update(cx, |this, cx| {
                this.read_phase(cx);
                this.take(answer, cx)
            });
        })
        .detach();
        cx.notify();
    }

    /// The sign-in code ended: ask for a new one, which opens in the browser.
    fn new_code(&mut self, cx: &mut Context<Self>) {
        self.opened = None;
        let _ = self.ask(Ask::SignIn);
        cx.notify();
    }

    fn take(&mut self, answer: Option<Answer>, cx: &mut Context<Self>) {
        match answer {
            Some(Answer::Runs(rows)) => {
                self.runs = rows.into_iter().map(|r| RunRow { took: r.ended_at.map(|e| e - r.started_at), state: State::from_status(&r.status), run: r.run, workflow: r.workflow }).collect();
                if self.run.is_none() {
                    // Open the newest failed run, else the newest.
                    if let Some(r) = self.runs.iter().find(|r| r.state == State::Failed).or(self.runs.first()) {
                        let run = r.run.clone();
                        self.open(run, cx);
                    }
                }
            }
            Some(Answer::Run(b)) => {
                let (view, journal) = *b;
                if Some(&view.index.run) != self.run.as_ref() {
                    return;
                }
                let first = self.buffer.is_none();
                let keep = self.buffer.as_ref().and_then(|b| b.lines.get(self.cursor)).map(|l| (l.step.clone(), l.label.clone()));
                self.seen = journal.last().and_then(|e| e.get("seq")).and_then(|s| s.as_u64()).unwrap_or(0);
                let buffer = Buffer::new(&view, &journal);
                self.cursor = match keep {
                    Some((step, label)) if !first => buffer.lines.iter().position(|l| l.step == step && l.label == label).unwrap_or(0),
                    _ => buffer.first_failure().or_else(|| buffer.first_ask()).unwrap_or(0),
                };
                self.buffer = Some(buffer);
                self.source = Some((view, journal));
                self.scroll_journal();
            }
            Some(Answer::Failed(e)) => self.message = Some((e, true)),
            Some(Answer::Unchanged | Answer::Done) | None => return,
        }
        cx.notify();
    }

    fn open(&mut self, run: String, cx: &mut Context<Self>) {
        if self.run.as_ref() == Some(&run) {
            return;
        }
        if !self.tabs.contains(&run) {
            self.tabs.insert(0, run.clone());
            self.tabs.truncate(4);
        }
        self.run = Some(run.clone());
        self.buffer = None;
        self.source = None;
        self.seen = 0;
        self.cursor = 0;
        let rx = self.ask(Ask::Load { run, seen: 0 });
        cx.spawn(async move |this, cx| {
            let answer = cx.background_executor().spawn(async move { rx.recv().ok() }).await;
            let _ = this.update(cx, |this, cx| this.take(answer, cx));
        })
        .detach();
        cx.notify();
    }

    fn scroll_journal(&self) {
        let Some(b) = &self.buffer else { return };
        let Some(line) = b.lines.get(self.cursor) else { return };
        let at = b.journal.iter().rposition(|j| b.belongs(j, line)).unwrap_or(b.journal.len().saturating_sub(1));
        self.journal_scroll.scroll_to_item(at, ScrollStrategy::Center);
    }

    fn select(&mut self, ix: usize, cx: &mut Context<Self>) {
        self.cursor = ix;
        self.scroll_journal();
        cx.notify();
    }

    fn step_by(&mut self, d: isize, cx: &mut Context<Self>) {
        let Some(b) = &self.buffer else { return };
        let mut i = self.cursor as isize;
        loop {
            i += d;
            if i < 0 || i as usize >= b.lines.len() {
                return;
            }
            if b.lines[i as usize].selectable() {
                return self.select(i as usize, cx);
            }
        }
    }

    fn down(&mut self, _: &Down, _: &mut Window, cx: &mut Context<Self>) {
        self.step_by(1, cx)
    }
    fn up(&mut self, _: &Up, _: &mut Window, cx: &mut Context<Self>) {
        self.step_by(-1, cx)
    }
    fn first_failure(&mut self, _: &FirstFailure, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(i) = self.buffer.as_ref().and_then(|b| b.first_failure()) {
            self.select(i, cx)
        }
    }

    /// A member may read and answer, not retry or reset.
    fn owners_only(&mut self, what: &str, cx: &mut Context<Self>) -> bool {
        if self.can_change() {
            return false;
        }
        self.message = Some((format!("{what}: only the owners may do that here"), true));
        cx.notify();
        true
    }

    /// The open run, all of it, as Markdown on the clipboard (model::for_agent).
    fn copy_for_agent(&mut self, _: &CopyForAgent, _: &mut Window, cx: &mut Context<Self>) {
        let Some((view, journal)) = &self.source else { return };
        let host = self.current.and_then(|i| self.hosts.hosts.get(i)).map(|h| if h.name == h.address { h.address.clone() } else { format!("{} ({})", h.name, h.address) });
        let text = model::for_agent(view, journal, host.as_deref());
        let (lines, run) = (text.lines().count(), model::short_run(&view.index.run));
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.message = Some((format!("copied {run} for an agent: {lines} lines of Markdown"), false));
        cx.notify();
    }

    fn retry(&mut self, _: &RetryStep, _: &mut Window, cx: &mut Context<Self>) {
        if self.owners_only("retry", cx) {
            return;
        }
        let Some((run, d)) = self.selected_detail() else { return };
        match d.step {
            Some(step) if d.state == State::Failed => self.act(Ask::Retry { run, step: step.clone() }, format!("retrying {step}…"), cx),
            _ => {
                self.message = Some(("retry: pick a failed step (j k)".into(), true));
                cx.notify();
            }
        }
    }

    fn reset(&mut self, _: &ResetFromHere, _: &mut Window, cx: &mut Context<Self>) {
        if self.owners_only("reset", cx) {
            return;
        }
        let Some((run, d)) = self.selected_detail() else { return };
        let node = d.node.clone();
        self.act(Ask::Reset { run, node: node.clone() }, format!("resetting from {node}…"), cx)
    }

    /// Answer the selected step, which waits on a person, with one of its choices.
    fn answer(&mut self, choice: model::Choice, cx: &mut Context<Self>) {
        let Some((run, d)) = self.selected_detail() else { return };
        if !d.answers.contains(&choice) {
            return;
        }
        self.act(Ask::Answer { run, id: crate::engine::signal_id(), payload: choice.payload }, format!("answering “{}”…", choice.label), cx)
    }

    fn selected_detail(&self) -> Option<(String, model::Detail)> {
        let b = self.buffer.as_ref()?;
        Some((b.run.clone(), b.detail(b.lines.get(self.cursor)?)))
    }

    fn act(&mut self, ask: Ask, doing: String, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.message = Some((doing, false));
        let rx = self.ask(ask);
        cx.spawn(async move |this, cx| {
            let answer = cx.background_executor().spawn(async move { rx.recv().ok() }).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                this.message = match answer {
                    Some(Answer::Failed(e)) => Some((e, true)),
                    _ => Some(("done: the run carries on".into(), false)),
                };
                this.seen = 0; // load it again
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

fn mono(d: Div) -> Div {
    d.font_family(FONT).text_size(px(12.)).line_height(px(ROW))
}

fn caps(text: impl Into<SharedString>) -> Div {
    div().text_size(px(10.5)).text_color(c(SECONDARY)).child(text.into())
}

fn key_chip(text: &'static str) -> Div {
    div().px(px(5.)).rounded(px(3.)).border_1().border_color(c(RULE)).text_size(px(10.5)).text_color(c(SECONDARY)).child(text)
}

fn button(label: &'static str, key: &'static str, primary: bool) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .px(px(10.))
        .py(px(3.))
        .rounded(px(3.))
        .border_1()
        .border_color(c(if primary { ACCENT } else { RULE }))
        .text_color(c(if primary { ACCENT } else { TEXT }))
        .child(label)
        .child(key_chip(key))
}

impl Render for RunWindow {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // While a host's address is typed, the run's keys (j, k, g f) are letters.
        mono(div())
            .when(self.adding.is_none(), |d| d.key_context(CONTEXT))
            .track_focus(&self.focus)
            .on_action(cx.listener(Self::down))
            .on_action(cx.listener(Self::up))
            .on_action(cx.listener(Self::retry))
            .on_action(cx.listener(Self::reset))
            .on_action(cx.listener(Self::first_failure))
            .on_action(cx.listener(Self::copy_for_agent))
            .size_full()
            .flex()
            .flex_col()
            .bg(c(BUFFER))
            .text_color(c(TEXT))
            .child(self.title_bar(cx))
            .child({
                let middle = div().flex().flex_1().min_h(px(0.)).child(self.sidebar(cx));
                if self.adding.is_some() {
                    middle.child(div().flex().flex_1().border_l_1().border_color(c(RULE)).child(self.add_card(cx)))
                } else if self.ready().is_some() {
                    middle
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .flex_1()
                                .min_w(px(0.))
                                .border_l_1()
                                .border_r_1()
                                .border_color(c(RULE))
                                .child(self.header(cx))
                                .child(self.buffer_view(cx))
                                .child(self.journal_view(cx)),
                        )
                        .child(self.detail_view(cx))
                } else {
                    middle.child(div().flex().flex_1().border_l_1().border_color(c(RULE)).child(self.opening(cx)))
                }
            })
            .child(self.command_line())
            .child(self.status_bar())
    }
}

/// A button on the sheet: a label to click.
fn sheet_button(label: &'static str, primary: bool) -> Div {
    div().px(px(12.)).py(px(4.)).rounded(px(3.)).border_1().border_color(c(if primary { ACCENT } else { RULE })).text_color(c(if primary { ACCENT } else { TEXT })).cursor_pointer().child(label)
}

impl RunWindow {
    /// The middle of the window until the source is open: finding the host, the sign-in sheet, or why it can't.
    fn opening(&self, cx: &mut Context<Self>) -> Div {
        let mut card = div().w(px(440.)).flex().flex_col().gap(px(14.)).p(px(24.)).rounded(px(6.)).border_1().border_color(c(RULE)).bg(c(PANEL));
        let title = |t: String| div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(t);
        let words = |t: String| div().text_color(c(SECONDARY)).child(t);
        card = match &self.phase {
            Phase::NoHost => card.child(caps("HOSTS")).child(title("Pick a host".into())).child(words("Open one from the list on the left, or add one with +.".into())),
            Phase::Finding(host) => card.child(caps("OPENING")).child(title(format!("Finding {host}…"))),
            Phase::Failed(why) => {
                let again = self.current;
                card.child(caps("CAN'T OPEN")).child(div().text_color(c(RED)).child(why.clone())).child(words("Check the address, and that the host is running.".into())).child(
                    div()
                        .flex()
                        .gap(px(8.))
                        .child(sheet_button("Try again", true).on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                if let Some(i) = again {
                                    this.switch(i, cx)
                                }
                            }),
                        ))
                        .child(sheet_button("Remove it", false).on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, window, cx| {
                                if let Some(i) = again {
                                    this.remove_host(i, window, cx)
                                }
                            }),
                        )),
                )
            }
            Phase::SignIn(sheet) => {
                card = card.child(caps("SIGN IN")).child(title(format!("Sign in to {}", sheet.host)));
                // A code that ended is no use: its digits go, and "Get a new code" stays.
                if !sheet.digits.is_empty() && sheet.ended.is_none() {
                    let mut digits = div().flex().gap(px(8.)).py(px(4.));
                    for d in sheet.digits.chars() {
                        digits = digits.child(
                            div()
                                .w(px(40.))
                                .h(px(48.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded(px(4.))
                                .border_1()
                                .border_color(c(RULE))
                                .bg(c(BUFFER))
                                .text_size(px(26.))
                                .text_color(c(ACCENT))
                                .child(d.to_string()),
                        );
                    }
                    card = card.child(words(format!("Your browser opened a page on {}. Check it shows these digits, then confirm there.", sheet.host))).child(digits);
                }
                match &sheet.ended {
                    None => {
                        let url = sheet.url.clone();
                        card.child(div().flex().items_center().gap(px(8.)).child(div().text_color(c(ACCENT)).child("●")).child(div().text_color(c(DIM)).child("waiting for you to confirm…")))
                            .child(div().flex().child(sheet_button("Open the page again", false).on_mouse_down(MouseButton::Left, cx.listener(move |_, _, _, cx| cx.open_url(&url)))))
                    }
                    Some(why) => card
                        .child(div().text_color(c(RED)).child(why.clone()))
                        .child(div().flex().child(sheet_button("Get a new code", true).on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| this.new_code(cx))))),
                }
            }
            Phase::Ready(_) => card,
        };
        div().flex().flex_1().min_h(px(0.)).items_center().justify_center().child(card)
    }

    /// Adding a host: its address (a host on the web, one on this Mac, or a folder), what each kind does, and why the
    /// last try didn't take.
    fn add_card(&self, cx: &mut Context<Self>) -> Div {
        let field = self.adding.as_ref();
        let text = field.map(|f| f.text.clone()).unwrap_or_default();
        let input = div()
            .track_focus(&self.field_focus)
            .on_key_down(cx.listener(Self::field_key))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, cx| {
                    this.field_focus.focus(window);
                    cx.notify();
                }),
            )
            .flex()
            .items_center()
            .h(px(32.))
            .px(px(10.))
            .rounded(px(4.))
            .border_1()
            .border_color(c(ACCENT))
            .bg(c(BUFFER))
            .cursor_text()
            .when(text.is_empty(), |d| d.child(div().w(px(2.)).h(px(16.)).bg(c(ACCENT))).child(div().pl(px(4.)).text_color(c(DIM)).child("https://spacesheep.dev/flow")))
            .when(!text.is_empty(), |d| d.child(div().text_color(c(TEXT)).child(text.clone())).child(div().w(px(2.)).h(px(16.)).bg(c(ACCENT))));
        let kind =
            |what: &'static str, how: &'static str| div().flex().gap(px(10.)).child(div().w(px(110.)).flex_none().text_color(c(TEXT)).child(what)).child(div().text_color(c(SECONDARY)).child(how));
        let mut card = div()
            .w(px(520.))
            .flex()
            .flex_col()
            .gap(px(14.))
            .p(px(24.))
            .rounded(px(6.))
            .border_1()
            .border_color(c(RULE))
            .bg(c(PANEL))
            .child(caps("ADD A HOST"))
            .child(div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child("Where are the flows?"))
            .child(input)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(kind("spacesheep.dev", "a host on the web: sign in with a code"))
                    .child(kind("localhost:8000", "on this Mac: straight in, no sign-in"))
                    .child(kind("~/project", "a folder: its runs.sqlite")),
            );
        if let Some(e) = field.and_then(|f| f.error.clone()) {
            card = card.child(div().text_color(c(RED)).child(e));
        }
        let mut buttons = div().flex().gap(px(8.)).child(sheet_button("Add and open", true).on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.submit(window, cx))));
        if !self.hosts.hosts.is_empty() {
            buttons = buttons.child(sheet_button("Cancel", false).on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.cancel_adding(window, cx))));
        }
        div().flex().flex_1().min_h(px(0.)).items_center().justify_center().child(card.child(buttons))
    }

    /// The hosts on the list: the open one marked, how each was reached, × to take one off; + adds one.
    fn hosts_section(&self, mut side: gpui::Stateful<Div>, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        side = side.child(
            div()
                .flex()
                .items_center()
                .px(px(14.))
                .pt(px(4.))
                .pb(px(4.))
                .child(div().flex_1().child(caps("HOSTS")))
                .child(div().px(px(4.)).text_color(c(ACCENT)).cursor_pointer().child("+").on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.start_adding(window, cx)))),
        );
        for (i, h) in self.hosts.hosts.iter().enumerate() {
            let active = self.current == Some(i) && self.adding.is_none();
            side = side.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .px(px(14.))
                    .border_l_2()
                    .border_color(c(if active { ACCENT } else { PANEL }))
                    .when(active, |d| d.bg(c(CURRENT)))
                    .child(div().flex_1().overflow_hidden().whitespace_nowrap().cursor_pointer().text_color(c(if active { TEXT } else { SECONDARY })).child(h.name.clone()).on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, window, cx| {
                            this.switch(i, cx);
                            this.focus.focus(window);
                        }),
                    ))
                    .child(div().text_color(c(DIM)).child(h.via.word()))
                    .child(div().px(px(2.)).text_color(c(DIM)).cursor_pointer().child("×").on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| this.remove_host(i, window, cx)))),
            );
        }
        side.child(div().h(px(8.)).border_b_1().border_color(c(RULE)))
    }

    fn title_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let mut bar = div().h(px(36.)).flex_none().flex().items_end().bg(c(BAR)).border_b_1().border_color(c(RULE)).pl(px(80.));
        bar = bar.child(div().h(px(36.)).flex().items_center().gap(px(8.)).pr(px(18.)).font_weight(FontWeight::SEMIBOLD).child("buffaflow"));
        for run in &self.tabs {
            let active = self.run.as_ref() == Some(run);
            let row = self.runs.iter().find(|r| &r.run == run);
            let state = row.map_or(State::NotRun, |r| r.state);
            let name = format!("{}/{}.run", row.map_or("run", |r| r.workflow.as_str()), model::short_run(run));
            let open = run.clone();
            bar = bar.child(
                div()
                    .h(px(36.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .px(px(16.))
                    .border_l_1()
                    .border_color(c(RULE))
                    .when(active, |d| d.bg(c(BUFFER)).border_t_2().border_color(c(ACCENT)))
                    .text_color(c(if active { TEXT } else { SECONDARY }))
                    .child(div().text_color(c(state_color(state))).child(state.glyph()))
                    .child(name)
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| this.open(open.clone(), cx))),
            );
        }
        bar
    }

    fn header(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let mut h = div().h(px(40.)).flex_none().flex().items_center().gap(px(12.)).px(px(16.)).border_b_1().border_color(c(RULE));
        let Some(b) = &self.buffer else { return h.child(div().text_color(c(DIM)).child("no run open")) };
        let status = b.status.to_ascii_uppercase();
        h = h
            .child(div().text_color(c(SECONDARY)).child(b.workflow.clone()))
            .child(div().text_color(c(DIM)).child("›"))
            .child(div().font_weight(FontWeight::SEMIBOLD).child(model::short_run(&b.run)))
            .child(
                div()
                    .px(px(6.))
                    .rounded(px(2.))
                    .font_weight(FontWeight::BOLD)
                    .when(b.failed(), |d| d.bg(c(RED)).text_color(c(BUFFER)))
                    .when(!b.failed(), |d| d.border_1().border_color(c(RULE)).text_color(c(SECONDARY)))
                    .child(status),
            )
            // The only part that gives way when the pane is narrow, so the buttons stay whole.
            .child(div().flex_1().min_w(px(0.)).overflow_hidden().whitespace_nowrap().text_color(c(SECONDARY)).child(format!(
                "started {} · {} after {}",
                model::clock(b.started_at),
                if b.failed() {
                    "failed"
                } else if b.ended_at.is_some() {
                    "ended"
                } else {
                    "running"
                },
                model::duration(b.elapsed())
            )))
            .child(
                button("Copy for agent", "⇧⌘C", false)
                    .flex_none()
                    .cursor_pointer()
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.copy_for_agent(&CopyForAgent, window, cx))),
            );
        if b.failed() && self.can_change() {
            h = h.child(button("Retry step", "⌘R", true).flex_none());
        }
        h
    }

    fn sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let mut side = div().w(px(230.)).flex_none().flex().flex_col().bg(c(PANEL)).py(px(10.)).id("sidebar").overflow_y_scroll();
        side = self.hosts_section(side, cx);
        if self.ready().is_none() || self.adding.is_some() {
            return side;
        }
        // A host's owners (WhoAmI): picking one opens its flows. `me` is the caller's own, the first.
        // Only when there's a choice: a host with one owner (buffaflow dev) needs no list of one.
        if let Some(ready) = self.ready().filter(|r| r.scopes.len() > 1) {
            side = side.child(div().px(px(14.)).pt(px(4.)).pb(px(4.)).child(caps("WHOSE FLOWS")));
            for (i, s) in ready.scopes.iter().enumerate() {
                let active = s.scope == ready.scope || (ready.scope == "me" && i == 0);
                let pick = s.scope.clone();
                side = side.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .px(px(14.))
                        .border_l_2()
                        .border_color(c(if active { ACCENT } else { PANEL }))
                        .when(active, |d| d.bg(c(CURRENT)))
                        .child(div().flex_1().overflow_hidden().whitespace_nowrap().text_color(c(if active { TEXT } else { SECONDARY })).child(s.title.clone()))
                        .child(div().text_color(c(DIM)).child(if s.can_change { "owner" } else { "member" }))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| this.pick_scope(pick.clone(), cx))),
                );
            }
            side = side.child(div().h(px(8.)).border_b_1().border_color(c(RULE)));
        }
        let current = self.buffer.as_ref().map(|b| b.workflow.clone());
        let mut groups: Vec<(String, Vec<RunRow>)> = model::group_by_workflow(&self.runs).into_iter().collect();
        // The open run's workflow first.
        groups.sort_by_key(|(w, _)| Some(w) != current.as_ref());
        for (workflow, rows) in groups {
            side = side.child(div().px(px(14.)).pt(px(10.)).pb(px(4.)).child(caps(format!("RUNS · {workflow}"))));
            for r in rows.into_iter().take(8) {
                let active = self.run.as_ref() == Some(&r.run);
                let open = r.run.clone();
                side = side.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .px(px(14.))
                        .when(active, |d| d.bg(c(CURRENT)))
                        .child(div().w(px(12.)).text_color(c(state_color(r.state))).child(r.state.glyph()))
                        .child(div().flex_1().child(model::short_run(&r.run)))
                        .child(div().text_color(c(DIM)).child(r.took.map(model::duration).unwrap_or_default()))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| this.open(open.clone(), cx))),
                );
            }
        }
        side
    }

    fn buffer_view(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let col = |w: f32, text: &'static str| div().w(px(w)).flex_none().child(caps(text));
        let head = div()
            .flex()
            .flex_none()
            .items_center()
            .h(px(24.))
            .border_b_1()
            .border_color(c(RULE))
            .pl(px(56.))
            .pr(px(12.))
            .child(div().flex_1().child(caps("STEP")))
            .child(col(76., "KIND"))
            .child(col(130., "STATE"))
            .child(
                div().w(px(TIMELINE_W)).flex_none().flex().justify_between().pr(px(8.)).child(caps("0s")).child(caps(self.buffer.as_ref().map(|b| model::duration(b.elapsed())).unwrap_or_default())),
            )
            .child(div().w(px(56.)).flex_none().flex().justify_end().child(caps("TIME")));
        let mut body = div().flex().flex_col().py(px(4.));
        if let Some(b) = &self.buffer {
            let total = b.elapsed().max(1.0);
            for (ix, line) in b.lines.iter().enumerate() {
                body = body.child(self.line_view(ix, line, total, cx));
            }
        }
        div().flex().flex_col().flex_none().max_h(px(370.)).child(head).child(div().id("buffer").flex_1().overflow_y_scroll().child(body))
    }

    fn line_view(&self, ix: usize, line: &Line, total: f64, cx: &mut Context<Self>) -> AnyElement {
        let selected = ix == self.cursor;
        let guides = "│ ".repeat(line.depth);
        if let LineKind::Diagnostic { text } = &line.kind {
            return div()
                .flex()
                .h(px(ROW + 2.))
                .items_center()
                .bg(c(DIAG))
                .border_b_1()
                .border_color(c(DIAG_RULE))
                .pl(px(56.))
                .child(div().text_color(c(DIM)).child(guides))
                .child(div().text_color(c(RED)).child(format!("└ {text}")))
                .into_any_element();
        }
        let (num, hint, kind) = match &line.kind {
            LineKind::Step { num, hint, kind, .. } => (format!("{num}"), hint.clone(), *kind),
            _ => (String::new(), None, ""),
        };
        let failed_row = line.state == State::Failed && line.step.is_some();
        let mut label = div().flex().flex_1().min_w(px(0.)).overflow_hidden().whitespace_nowrap().gap(px(0.)).child(div().text_color(c(DIM)).child(guides));
        label = match &line.kind {
            LineKind::Items { from, to, .. } if to > from => label
                .child(div().text_color(c(SECONDARY)).child(line.label.clone()))
                .child(div().ml(px(8.)).px(px(4.)).border_1().border_color(c(RULE)).rounded(px(2.)).text_color(c(DIM)).text_size(px(11.)).child(format!("{} items", to - from + 1))),
            _ => label.child(div().when(line.state == State::NotRun, |d| d.text_color(c(SECONDARY))).child(line.label.clone())),
        };
        if let Some(h) = hint {
            label = label.child(div().ml(px(8.)).text_color(c(DIM)).child(format!("← {h}")));
        }
        let mut bars = div().w(px(TIMELINE_W)).flex_none().h(px(ROW)).relative().pr(px(8.));
        let width = (TIMELINE_W - 8.) as f64;
        for s in &line.spans {
            let left = (s.from / total * width).clamp(0.0, width);
            let w = ((s.to - s.from) / total * width).max(2.0).min(width - left + 0.5);
            let bar = div().absolute().top(px(7.)).left(px(left as f32)).w(px(w as f32)).h(px(6.)).rounded(px(1.));
            bars = bars.child(match s.state {
                State::Failed => bar.bg(c(RED)),
                State::Waiting | State::Running => bar.border_1().border_dashed().border_color(c(SECONDARY)),
                State::Cancelled => bar.border_1().border_color(c(DIM)),
                _ => bar.bg(c(DONE_BAR)),
            });
        }
        div()
            .id(("line", ix))
            .flex()
            .items_center()
            .h(px(ROW))
            .pr(px(12.))
            .border_l_2()
            .border_color(c(if selected { ACCENT } else { BUFFER }))
            .when(failed_row, |d| d.bg(c(FAILED_ROW)))
            .when(selected && !failed_row, |d| d.bg(c(CURRENT)))
            .child(div().w(px(30.)).flex_none().flex().justify_end().pr(px(8.)).text_color(c(DIM)).child(num))
            .child(div().w(px(16.)).flex_none().text_color(c(state_color(line.state))).child(line.state.glyph()))
            .child(label)
            .child(div().w(px(76.)).flex_none().text_color(c(SECONDARY)).child(kind))
            .child(div().w(px(130.)).flex_none().overflow_hidden().whitespace_nowrap().text_color(c(if line.state == State::Failed { RED } else { SECONDARY })).child(line.state_text.clone()))
            .child(bars)
            .child(div().w(px(56.)).flex_none().flex().justify_end().text_color(c(SECONDARY)).child(line.time.map(model::duration).unwrap_or_else(|| "–".into())))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.focus.focus(window);
                this.select(ix, cx)
            }))
            .into_any_element()
    }

    fn journal_view(&self, _cx: &mut Context<Self>) -> impl IntoElement {
        let n = self.buffer.as_ref().map_or(0, |b| b.journal.len());
        let tabs = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(24.))
            .h(px(30.))
            .px(px(16.))
            .border_t_1()
            .border_b_1()
            .border_color(c(RULE))
            .child(div().flex().gap(px(6.)).child(div().font_weight(FontWeight::SEMIBOLD).child("JOURNAL")).child(div().text_color(c(SECONDARY)).child(format!("{n}"))))
            .child(div().flex_1())
            .child(caps("selected step's lines marked"));
        let rows: Vec<(u64, String, State, String, String, String, bool)> = match &self.buffer {
            Some(b) => {
                let sel = b.lines.get(self.cursor);
                b.journal.iter().map(|j| (j.seq, model::clock(j.at), j.state, j.who.clone(), j.what.clone(), j.detail.clone(), sel.is_some_and(|l| b.belongs(j, l)))).collect()
            }
            None => vec![],
        };
        let list = uniform_list("journal", rows.len(), move |range, _, _| {
            range
                .map(|i| {
                    let (seq, at, state, who, what, detail, mine) = rows[i].clone();
                    div()
                        .flex()
                        .w_full()
                        .h(px(19.))
                        .items_center()
                        .px(px(14.))
                        .border_l_2()
                        .border_color(c(if mine { ACCENT } else { BUFFER }))
                        .when(mine, |d| d.bg(c(0x131a1a)))
                        .text_color(c(if mine { TEXT } else { DIM }))
                        .child(div().w(px(36.)).child(format!("{seq}")))
                        .child(div().w(px(16.)).text_color(c(if state == State::Failed { RED } else { DIM })).child(state.glyph()))
                        .child(div().w(px(100.)).child(at))
                        .child(div().w(px(200.)).overflow_hidden().whitespace_nowrap().child(who))
                        .child(
                            div()
                                .w(px(90.))
                                .text_color(c(if state == State::Failed && mine {
                                    RED
                                } else if mine {
                                    TEXT
                                } else {
                                    DIM
                                }))
                                .child(what),
                        )
                        .child(div().flex_1().overflow_hidden().whitespace_nowrap().child(detail))
                })
                .collect()
        })
        .track_scroll(self.journal_scroll.clone())
        .flex_1();
        div().flex().flex_col().flex_1().min_h(px(0.)).child(tabs).child(list)
    }

    fn detail_view(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let mut pane = div().w(px(300.)).flex_none().flex().flex_col().gap(px(14.)).bg(c(PANEL)).p(px(16.)).id("detail").overflow_y_scroll();
        let Some((_, d)) = self.selected_detail() else { return pane };
        pane = pane.child(div().flex().flex_col().child(div().text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(d.title.clone())).child(caps(d.subtitle.clone())));
        if let Some(e) = &d.error {
            pane = pane.child(div().flex().gap(px(6.)).child(div().text_color(c(RED)).child("✗")).child(div().font_weight(FontWeight::SEMIBOLD).child(e.clone())));
        }
        if d.state == State::Failed && d.step.is_some() && self.can_change() {
            pane = pane.child(div().flex().gap(px(8.)).child(button("Retry step", "⌘R", false)).child(button("Reset", "⇧⌘R", false)));
        }
        if !d.answers.is_empty() {
            let mut row = div().flex().flex_wrap().gap(px(8.));
            for (i, choice) in d.answers.iter().enumerate() {
                let picked = choice.clone();
                row = row.child(
                    div()
                        .id(("answer", i))
                        .px(px(10.))
                        .py(px(3.))
                        .rounded(px(3.))
                        .border_1()
                        .border_color(c(if i == 0 { ACCENT } else { RULE }))
                        .text_color(c(if i == 0 { ACCENT } else { TEXT }))
                        .child(choice.label.clone())
                        .on_click(cx.listener(move |this, _, _, cx| this.answer(picked.clone(), cx))),
                );
            }
            pane = pane.child(div().flex().flex_col().gap(px(6.)).child(caps("WAITING ON YOUR ANSWER")).child(row));
        }
        let kv = |k: &'static str, v: String| div().flex().child(div().w(px(64.)).flex_none().text_color(c(SECONDARY)).child(k)).child(div().flex_1().child(v));
        let mut step = div().flex().flex_col().child(caps("STEP"));
        if let Some(k) = &d.key {
            step = step.child(kv("key", k.clone()));
        }
        if let Some(p) = &d.policy {
            step = step.child(kv("policy", p.clone()));
        }
        pane = pane.child(step);
        if let Some(input) = &d.input {
            let mut code = div().flex().flex_col().p(px(8.)).rounded(px(3.)).border_1().border_color(c(RULE)).bg(c(BUFFER));
            for (i, l) in input.lines().take(16).enumerate() {
                code = code.child(div().flex().child(div().w(px(22.)).text_color(c(DIM)).child(format!("{}", i + 1))).child(div().whitespace_nowrap().child(l.to_string())));
            }
            pane = pane.child(div().flex().flex_col().gap(px(4.)).child(caps("INPUT")).child(code));
        }
        pane = pane.child(div().flex().flex_col().child(caps("OUTPUT")).child(div().text_color(c(SECONDARY)).child(d.output.lines().take(8).collect::<Vec<_>>().join("\n"))));
        if !d.tries.is_empty() {
            let mut tries =
                div().flex().flex_col().child(div().flex().justify_between().child(caps("TRIES")).child(caps(format!("{} of {} used", d.tries.len(), d.max_tries.unwrap_or(d.tries.len() as u64)))));
            for t in &d.tries {
                let failed = t.failed.is_some();
                tries = tries.child(
                    div()
                        .flex()
                        .gap(px(8.))
                        .child(div().w(px(12.)).text_color(c(if failed { RED } else { SECONDARY })).child(if failed { "✗" } else { "✓" }))
                        .child(format!("try {}", t.attempt))
                        .child(div().text_color(c(SECONDARY)).child(format!("{} · {}", model::clock(t.start), t.end.map(|e| model::duration(e - t.start)).unwrap_or_else(|| "running".into())))),
                );
            }
            pane = pane.child(tries);
        }
        let key = |k: &'static str, what: &'static str| div().flex().gap(px(10.)).items_center().child(div().w(px(44.)).child(key_chip(k))).child(div().text_color(c(SECONDARY)).child(what));
        let mut keys = div().flex().flex_col().gap(px(4.)).child(caps("KEYS"));
        if self.can_change() {
            keys = keys.child(key("⌘R", "retry this step only")).child(key("⇧⌘R", "reset from this node"));
        }
        pane.child(keys.child(key("j k", "move between steps")).child(key("g f", "first failure")).child(key("⇧⌘C", "copy the run for an agent")))
    }

    fn command_line(&self) -> impl IntoElement {
        let (text, error) = self.message.clone().unwrap_or(("type a command or a step name…".into(), false));
        div()
            .h(px(26.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .bg(c(BAR))
            .border_t_1()
            .border_color(c(RULE))
            .child(div().text_color(c(ACCENT)).child(":"))
            .child(div().flex_1().text_color(c(if error { RED } else { DIM })).child(text))
            .child(key_chip("⌘K"))
            .child(div().text_color(c(SECONDARY)).child("commands"))
    }

    fn status_bar(&self) -> impl IntoElement {
        let cell = |d: Div| d.px(px(10.)).border_r_1().border_color(c(RULE));
        let mut bar = div().h(px(24.)).flex_none().flex().items_center().bg(c(STATUS)).border_t_1().border_color(c(RULE)).text_size(px(11.)).text_color(c(SECONDARY));
        let place = match &self.phase {
            Phase::Ready(r) => r.place.clone(),
            Phase::Finding(host) => format!("finding {host}…"),
            Phase::SignIn(s) => format!("signing in to {}", s.host),
            Phase::Failed(_) => "not open".into(),
            Phase::NoHost => "no host open".into(),
        };
        let Some(b) = &self.buffer else { return bar.child(cell(div()).child(if self.ready().is_some() { "engine ready".to_string() } else { place })) };
        let item = b.lines.get(self.cursor).map(|l| b.detail(l)).map(|d| d.title).unwrap_or_default();
        bar = bar
            .child(cell(div()).font_weight(FontWeight::BOLD).text_color(c(if b.failed() { RED } else { TEXT })).child(b.status.to_ascii_uppercase()))
            .child(cell(div().flex().gap(px(6.))).child(div().text_color(c(ACCENT)).child("●")).child("engine ready"))
            .child(cell(div()).child(place))
            .child(cell(div()).child(format!("✓ {}  ◐ {}  ✗ {}  · {}", b.counts.done, b.counts.waiting, b.counts.failed, b.counts.not_run)))
            .child(div().flex_1())
            .child(cell(div()).child(item))
            .child(cell(div()).child(format!("journal {}", b.journal.len())))
            .child(div().px(px(10.)).child(format!("{} {}", b.workflow, model::short_run(&b.run))));
        bar
    }
}

pub fn bind_keys(cx: &mut App) {
    use gpui::KeyBinding;
    cx.bind_keys([
        KeyBinding::new("j", Down, Some(CONTEXT)),
        KeyBinding::new("down", Down, Some(CONTEXT)),
        KeyBinding::new("k", Up, Some(CONTEXT)),
        KeyBinding::new("up", Up, Some(CONTEXT)),
        KeyBinding::new("cmd-r", RetryStep, Some(CONTEXT)),
        KeyBinding::new("cmd-shift-r", ResetFromHere, Some(CONTEXT)),
        KeyBinding::new("g f", FirstFailure, Some(CONTEXT)),
        KeyBinding::new("cmd-shift-c", CopyForAgent, Some(CONTEXT)),
    ]);
}
