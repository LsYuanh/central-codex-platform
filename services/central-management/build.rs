// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Build the same Vite entry as Tauri. Only generated, explicitly typed assets
// can be requested. No runtime filesystem lookups or fallback to the prototype.
use std::{env, fs, path::PathBuf, process::Command};
fn main() {
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../..");
    let app = root.join("apps/central");
    for path in [
        "apps/central/src",
        "apps/desktop/src/UiIcon.tsx",
        "apps/central/vite.config.ts",
        "apps/central/index.html",
        "apps/central/package.json",
        "package-lock.json",
    ] {
        println!("cargo:rerun-if-changed={}", root.join(path).display());
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let dist = out.join("central-web");
    let status = Command::new("node")
        .arg(root.join("node_modules/vite/bin/vite.js"))
        .args(["build", "--outDir"])
        .arg(&dist)
        .arg("--emptyOutDir")
        .current_dir(app)
        .status()
        .expect("Node required for central UI");
    assert!(status.success(), "Failed to build shared central UI");
    let mut code =
        String::from("fn asset(path:&str)->Option<(&'static str,&'static [u8])>{match path{\n");
    for file in fs::read_dir(dist.join("assets"))
        .unwrap()
        .map(|x| x.unwrap().path())
        .chain([dist.join("index.html")])
    {
        let mime = match file.extension().and_then(|s| s.to_str()) {
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("html") => "text/html; charset=utf-8",
            Some("svg") => "image/svg+xml",
            _ => continue,
        };
        let route = if file.ends_with("index.html") {
            "/".to_string()
        } else {
            format!("/assets/{}", file.file_name().unwrap().to_str().unwrap())
        };
        code.push_str(&format!(
            "{route:?}=>Some(({mime:?},include_bytes!({file:?}))),\n"
        ));
    }
    code.push_str("_=>None}}");
    fs::write(out.join("assets.rs"), code).unwrap();
}
