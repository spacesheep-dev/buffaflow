//! Buffaflow's desktop app. With no arguments it opens the hosts on its own list (hosts.json in the app's support
//! folder): the last one open, or a card to add one. A host is a URL (Spacesheep, `buffaflow dev` on this machine) or a
//! project folder's runs.sqlite; a URL's host says how to reach it (docs/hosts.md): a connect code confirmed in the
//! browser, the key then kept in the Keychain, or straight in.
//! `buffaflow-desktop --host <url> [--scope <scope>]` or `buffaflow-desktop <folder>` adds it to the list and opens it;
//! BFDESK_KEY, when set, is that host's key instead of a sign-in.
#[cfg(test)]
mod e2e;
mod engine;
mod hosts;
mod keys;
mod model;
mod remote;
mod ui;

use gpui::prelude::*;
use gpui::{point, px, size, App, Application, Bounds, KeyBinding, TitlebarOptions, WindowBounds, WindowOptions};
use std::sync::Arc;
use std::time::Duration;

gpui::actions!(app, [Quit]);

const USAGE: &str = "usage: buffaflow-desktop                 the hosts on the app's list (add one in the window)
       buffaflow-desktop --host <url> [--scope <scope>] [--run <id>]
       buffaflow-desktop <folder> [--run <id>]
  --host: a host's flows: spacesheep.dev/flow, localhost:8000 (buffaflow dev), any https:// URL; or BFDESK_HOST
  <folder>: a project folder's runs.sqlite; BUFFAFLOW_HOST: the host that runs its steps, for a retry
  --scope: whose flows on the host (default me: your own); or BFDESK_SCOPE
  BFDESK_KEY: the --host's key (else a connect code when it signs people in, the key kept in the Keychain)
  BFDESK_HOSTS: the hosts list's file (default ~/Library/Application Support/Buffaflow/hosts.json)";

fn main() {
    let mut args = std::env::args().skip(1);
    let mut folder = None;
    let mut run = None;
    let mut host = std::env::var("BFDESK_HOST").ok().filter(|h| !h.is_empty());
    let mut scope = std::env::var("BFDESK_SCOPE").ok().filter(|s| !s.is_empty());
    while let Some(a) = args.next() {
        match a.as_str() {
            "--run" => run = args.next(),
            "--host" => host = args.next(),
            "--scope" => scope = args.next(),
            "-h" | "--help" => {
                println!("{USAGE}");
                return;
            }
            // macOS hands an app opened from Finder a -psn_… argument on older systems.
            a if a.starts_with("-psn_") => {}
            _ => folder = Some(a),
        }
    }
    let mut list = hosts::Hosts::load(hosts::Hosts::default_file());
    // A host or folder named here joins the list and opens; else the last one open does, or the add card.
    let named = host.as_deref().or(folder.as_deref()).map(|typed| {
        let typed = if host.is_none() { absolute(typed) } else { typed.to_string() };
        list.add(&typed).unwrap_or_else(|e| {
            eprintln!("buffaflow-desktop: {e}");
            std::process::exit(2)
        })
    });
    if named.is_some() {
        if let Err(e) = list.save() {
            eprintln!("buffaflow-desktop: the hosts list wasn't saved: {e}");
        }
    }
    let open = named.or_else(|| list.last.as_ref().and_then(|l| list.find(l))).or((!list.hosts.is_empty()).then_some(0));
    let opener = ui::Opener {
        keys: Arc::new(keys::Keychain { service: keys::SERVICE.into() }),
        device: format!("Buffaflow on {}", mac_name()),
        cli: host.as_ref().and(named).map(|i| (list.hosts[i].address.clone(), std::env::var("BFDESK_KEY").ok().filter(|k| !k.is_empty()), scope.clone().unwrap_or_else(|| "me".into()))),
        step_host: std::env::var("BUFFAFLOW_HOST").ok(),
        every: Duration::from_secs(2),
    };

    // The window opens at once; the engine thread finds the host (or opens the runs file) behind it.
    let mut start = Some((opener, list, open, run));
    Application::new().run(move |cx: &mut App| {
        ui::bind_keys(cx);
        cx.on_action(|_: &Quit, cx| cx.quit());
        cx.bind_keys([KeyBinding::new("cmd-q", Quit, None)]);
        cx.on_window_closed(|cx| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(1280.), px(800.)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions { title: Some("Buffaflow".into()), appears_transparent: true, traffic_light_position: Some(point(px(12.), px(12.))) }),
                focus: std::env::var_os("BUFFAFLOW_DESKTOP_QUIET").is_none(),
                show: true,
                ..Default::default()
            },
            |window, cx| {
                let (opener, list, open, run) = start.take().expect("one window");
                cx.new(|cx| ui::RunWindow::new(opener, list, open, run, window, cx))
            },
        )
        .expect("open the window");
        // BUFFAFLOW_DESKTOP_QUIET=1: open behind other windows, without taking focus (for stills).
        if std::env::var_os("BUFFAFLOW_DESKTOP_QUIET").is_none() {
            cx.activate(true);
        }
    });
}

/// A folder as typed, from the current folder.
fn absolute(typed: &str) -> String {
    if typed.starts_with('/') || typed.starts_with('~') {
        return typed.to_string();
    }
    std::env::current_dir().map(|d| d.join(typed)).and_then(|p| p.canonicalize()).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|_| typed.to_string())
}

/// This Mac's name, as Sharing settings show it ("James's MacBook"), for the key's name on the host.
fn mac_name() -> String {
    std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "this Mac".into())
}
