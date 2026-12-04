//! nbreview-native: a standalone review window for GitHub pull requests with Jupyter notebooks.
//!
//! Usage:
//!   nbreview-native OWNER/REPO#N          review a pull request (or pass its URL)
//!   nbreview-native --local BASE HEAD     compare two local notebooks, without GitHub

mod app;
mod core;
mod github;
mod model;

use anyhow::{Context as _, Result, bail};
use gpui_kit::component::Root;
use gpui_kit::*;
use std::sync::Arc;

enum Target {
    Pr { owner: String, repo: String, number: u64 },
    Local { base: String, head: String },
}

fn parse_args() -> Result<Target> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [flag, base, head] if flag == "--local" => Ok(Target::Local { base: base.clone(), head: head.clone() }),
        [pr] => {
            let (owner, repo, number) = github::parse_pr_ref(pr).context("expected OWNER/REPO#N or a pull request URL")?;
            Ok(Target::Pr { owner, repo, number })
        }
        _ => bail!("usage: nbreview-native OWNER/REPO#N | --local BASE.ipynb HEAD.ipynb"),
    }
}

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let target = parse_args()?;
    let local = match &target {
        Target::Local { base, head } => {
            let name = std::path::Path::new(head).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            Some(model::FileData::local(&name, &std::fs::read_to_string(base)?, &std::fs::read_to_string(head)?)?)
        }
        Target::Pr { .. } => None,
    };
    let gh = match &target {
        Target::Pr { .. } => Some(Arc::new(github::GitHub::new(github::find_token()?)?)),
        Target::Local { .. } => None,
    };

    gpui_kit::application().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, size(px(1500.), px(950.)), cx))),
            titlebar: Some(TitlebarOptions { title: Some("Notebook Review".into()), ..Default::default() }),
            ..Default::default()
        };
        gpui_kit::open_window(options, cx, move |window, cx| {
            let view = cx.new(|cx| match (target, local, gh) {
                (Target::Pr { owner, repo, number }, _, Some(gh)) => app::ReviewApp::for_pr(gh, owner, repo, number, cx),
                (_, Some(data), _) => app::ReviewApp::for_local(data, cx),
                _ => unreachable!("arguments were checked"),
            });
            cx.new(|cx| Root::new(view, window, cx))
        })
        .expect("failed to open window");
    });
    Ok(())
}
