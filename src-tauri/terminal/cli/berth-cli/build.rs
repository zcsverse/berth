use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=BERTH_EMBED_STATIC_DIR");
    if std::env::var_os("CARGO_FEATURE_EMBED_FRONTEND").is_none() {
        return;
    }

    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
    let generated = out_dir.join("embedded_frontend.rs");

    let static_dir = std::env::var_os("BERTH_EMBED_STATIC_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
                .join("../../../../out")
        });

    let mut files = Vec::new();
    if static_dir.is_dir() {
        println!("cargo:rerun-if-changed={}", static_dir.display());
        collect_files(&static_dir, &static_dir, &mut files);
        files.sort_by(|a, b| a.0.cmp(&b.0));
    }

    if files.is_empty() || !files.iter().any(|(rel, _)| rel == "index.html") {
        println!(
            "cargo:warning=embed-frontend enabled, but {} is missing or has no index.html; \
             set BERTH_EMBED_STATIC_DIR to a built out/ directory to embed frontend assets",
            static_dir.display()
        );
        fs::write(
            &generated,
            "pub const EMBEDDED_FILES_COUNT: usize = 0;\n\
             pub fn lookup(_path: &str) -> Option<&'static [u8]> { None }\n",
        )
        .expect("write empty embedded_frontend.rs");
        return;
    }

    let mut code = String::new();
    code.push_str(&format!(
        "pub const EMBEDDED_FILES_COUNT: usize = {};\n",
        files.len()
    ));
    code.push_str("pub fn lookup(path: &str) -> Option<&'static [u8]> {\n    match path {\n");
    for (rel, abs) in &files {
        println!("cargo:rerun-if-changed={}", abs.display());
        let rel_lit = format!("{rel:?}");
        let abs_str = abs.to_string_lossy();
        let abs_lit = format!("{abs_str:?}");
        code.push_str(&format!(
            "        {rel_lit} => Some(include_bytes!({abs_lit})),\n"
        ));
    }
    code.push_str("        _ => None,\n    }\n}\n");
    fs::write(&generated, code).expect("write embedded_frontend.rs");
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let normalized = rel
                    .components()
                    .filter_map(|c| c.as_os_str().to_str())
                    .collect::<Vec<_>>()
                    .join("/");
                if let Ok(canonical) = fs::canonicalize(&path) {
                    out.push((normalized, canonical));
                } else {
                    out.push((normalized, path));
                }
            }
        }
    }
}
