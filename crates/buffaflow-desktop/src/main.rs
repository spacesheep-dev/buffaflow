//! Buffaflow's desktop app: `buffaflow-desktop [folder] [--run <id>]` opens a project's runs.sqlite (the current
//! folder when none is given), its steps going to the host at BUFFAFLOW_HOST, as with `buffaflow dev`.
//! `buffaflow-desktop --host <url> [--scope <scope>]` opens a host's flows instead (docs/hosts.md): Spacesheep, or
//! `buffaflow dev` on this machine. Its key, when it signs people in, is BFDESK_KEY.
#[cfg(test)]
mod e2e;
mod engine;
mod model;
mod remote;
mod ui;

use gpui::prelude::*;
use gpui::{point, px, size, App, Application, Bounds, KeyBinding, TitlebarOptions, WindowBounds, WindowOptions};
use std::path::PathBuf;

gpui::actions!(app, [Quit]);

const USAGE: &str = "usage: buffaflow-desktop [folder] [--run <id>]
       buffaflow-desktop --host <url> [--scope <scope>] [--run <id>]
  folder: holds runs.sqlite (default: this folder); BUFFAFLOW_HOST: the host that runs steps, for a retry
  --host: a host's flows (https://…, or http://127.0.0.1:<port> for buffaflow dev); or BFDESK_HOST
  --scope: whose flows on it (default me: your own); or BFDESK_SCOPE
  BFDESK_KEY: the key, for a host that signs people in";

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
            _ => folder = Some(PathBuf::from(a)),
        }
    }
    let open = match host {
        Some(url) => engine::Open::Remote { url, key: std::env::var("BFDESK_KEY").ok(), scope: scope.unwrap_or_else(|| "me".into()) },
        None => {
            let folder = folder.unwrap_or_else(|| PathBuf::from(".")).canonicalize().unwrap_or_else(|e| {
                eprintln!("buffaflow-desktop: {e}");
                std::process::exit(2)
            });
            let db = folder.join("runs.sqlite");
            if !db.exists() {
                eprintln!("buffaflow-desktop: no runs.sqlite in {}", folder.display());
                std::process::exit(2);
            }
            engine::Open::Local { db, host: std::env::var("BUFFAFLOW_HOST").ok() }
        }
    };
    let engine = engine::Engine::start(open).unwrap_or_else(|e| {
        eprintln!("buffaflow-desktop: {e}");
        std::process::exit(1)
    });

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
            |window, cx| cx.new(|cx| ui::RunWindow::new(engine, run, window, cx)),
        )
        .expect("open the window");
        // BUFFAFLOW_DESKTOP_QUIET=1: open behind other windows, without taking focus (for stills).
        if std::env::var_os("BUFFAFLOW_DESKTOP_QUIET").is_none() {
            cx.activate(true);
        }
    });
}
