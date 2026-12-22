//! Register exact paths from the read-only production build at startup.
//! Request paths are never used to look up files on disk.
use crate::service::AppState;
use axum::Router;
use std::{fs, path::Path};
use tower_http::services::ServeFile;

const PUBLIC_FILES: &[&str] = &[
    "index.html",
    "privacy.html",
    "data-notices.html",
    "favicon.svg",
    "favicon.ico",
    "apple-touch-icon.png",
    "sw.js",
    "fonts/dm-sans-latin-variable.woff2",
    "fonts/manrope-latin-variable.woff2",
    "fonts/big-shoulders-latin-variable.woff2",
    "fonts/inter-latin-variable.woff2",
    "fonts/DM-Sans-OFL.txt",
    "fonts/Manrope-OFL.txt",
    "fonts/Big-Shoulders-OFL.txt",
    "fonts/Inter-OFL.txt",
];

pub(super) fn mount(mut router: Router<AppState>, root: &Path) -> Router<AppState> {
    for &file in PUBLIC_FILES {
        let path = root.join(file);
        if !path.symlink_metadata().is_ok_and(|meta| meta.is_file())
            || (file.starts_with("fonts/") && root.join("fonts").is_symlink())
        {
            continue;
        }
        if file == "index.html" {
            for route in ["/", "/display", "/display/"] {
                router = router.route_service(route, ServeFile::new(&path));
            }
        }
        if file == "apple-touch-icon.png" {
            // iOS can probe these names before reading the document's icon links.
            // Serve the same pinned PNG even if an alias file exists on disk.
            router =
                router.route_service("/apple-touch-icon-precomposed.png", ServeFile::new(&path));
            for size in [57, 72, 76, 114, 120, 144, 152, 167, 180, 240] {
                for suffix in ["", "-precomposed"] {
                    let alias = format!("/apple-touch-icon-{size}x{size}{suffix}.png");
                    router = router.route_service(&alias, ServeFile::new(&path));
                }
            }
        }
        router = router.route_service(&format!("/{file}"), ServeFile::new(path));
    }

    // Vite emits flat, fingerprinted JS and CSS bundles. The build also
    // verifies these names against Vite's manifest before shipping them.
    let assets = root.join("assets");
    if !assets.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
        return router;
    }
    let Ok(entries) = fs::read_dir(assets) else {
        return router;
    };
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str()
            && is_bundle(name)
            && entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            router = router.route_service(&format!("/assets/{name}"), ServeFile::new(entry.path()));
        }
    }
    router
}

fn is_bundle(name: &str) -> bool {
    let Some((stem, "js" | "css")) = name.rsplit_once('.') else {
        return false;
    };
    stem.len() > 9
        && stem.as_bytes()[stem.len() - 9] == b'-'
        && stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
