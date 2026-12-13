//! Buffaflow's desktop app: `buffaflow-desktop [folder] [--run <id>]`. The folder holds the project's runs.sqlite
//! (the current folder when none is given); steps go to the host at BUFFAFLOW_HOST, as with `buffaflow dev`.
mod engine;
mod model;
mod ui;

use gpui::prelude::*;
use gpui::{point, px, size, App, Application, Bounds, KeyBinding, TitlebarOptions, WindowBounds, WindowOptions};
use std::path::PathBuf;

gpui::actions!(app, [Quit]);

fn main() {
    let mut args = std::env::args().skip(1);
    let mut folder = None;
    let mut run = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--run" => run = args.next(),
            "-h" | "--help" => {
                println!("usage: buffaflow-desktop [folder] [--run <id>]\n  folder: holds runs.sqlite (default: this folder)\n  BUFFAFLOW_HOST: the host that runs steps, for a retry");
                return;
            }
            _ => folder = Some(PathBuf::from(a)),
        }
    }
    let folder = folder.unwrap_or_else(|| PathBuf::from(".")).canonicalize().unwrap_or_else(|e| {
        eprintln!("buffaflow-desktop: {e}");
        std::process::exit(2)
    });
    let db = folder.join("runs.sqlite");
    if !db.exists() {
        eprintln!("buffaflow-desktop: no runs.sqlite in {}", folder.display());
        std::process::exit(2);
    }
    let engine = engine::Engine::start(db, std::env::var("BUFFAFLOW_HOST").ok()).unwrap_or_else(|e| {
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
            |window, cx| cx.new(|cx| ui::RunWindow::new(engine, folder, run, window, cx)),
        )
        .expect("open the window");
        // BUFFAFLOW_DESKTOP_QUIET=1: open behind other windows, without taking focus (for stills).
        if std::env::var_os("BUFFAFLOW_DESKTOP_QUIET").is_none() {
            cx.activate(true);
        }
    });
}
