use flate2::write::GzEncoder;
use flate2::Compression;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn walk_dir(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk_dir(&path, base, out);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(base) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                out.push((rel_str, path));
            }
        }
    }
}

fn should_gzip(rel: &str) -> bool {
    rel.ends_with(".js")
        || rel.ends_with(".css")
        || rel.ends_with(".html")
        || rel.ends_with(".json")
        || rel.ends_with(".svg")
        || rel.ends_with(".ttf")
}

fn main() {
    println!("cargo:rerun-if-changed=../frontend/dist");
    println!("cargo:rerun-if-changed=../frontend/public/favicon.ico");

    // Embed Windows .exe icon (My Tiny Library librarian mascot)
    #[cfg(target_os = "windows")]
    {
        let ico_path = Path::new("../frontend/public/favicon.ico");
        if ico_path.exists() {
            let mut res = winresource::WindowsResource::new();
            res.set_icon(ico_path.to_str().unwrap());
            if let Err(e) = res.compile() {
                println!("cargo:warning=Windows icon was not embedded: {e}");
            }
        }
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let compressed_root = out_dir.join("embedded_dist");
    let _ = fs::remove_dir_all(&compressed_root);
    fs::create_dir_all(&compressed_root).unwrap();

    let dist_dir = Path::new("../frontend/dist");
    if !dist_dir.join("index.html").is_file() {
        panic!(
            "frontend/dist/index.html is missing: build the frontend first (cd frontend && npm run build) before building the server"
        );
    }
    let mut files = Vec::new();
    walk_dir(dist_dir, dist_dir, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut code = String::from(
        "pub struct EmbeddedAsset { pub bytes: &'static [u8], pub gzipped: bool }\n\
         pub fn get_asset(path: &str) -> Option<EmbeddedAsset> {\n\
         \tmatch path {\n",
    );

    for (idx, (rel, abs_path)) in files.iter().enumerate() {
        let raw = fs::read(abs_path).expect("failed to read dist asset");
        let gz = should_gzip(rel) && raw.len() > 256;
        let out_file = compressed_root.join(format!("asset_{idx}.bin"));
        if gz {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
            encoder.write_all(&raw).unwrap();
            let compressed = encoder.finish().unwrap();
            fs::write(&out_file, compressed).unwrap();
        } else {
            fs::write(&out_file, raw).unwrap();
        }
        let inc_path = out_file.to_string_lossy().replace('\\', "/");
        code.push_str(&format!(
            "\t\t{:?} => Some(EmbeddedAsset {{ bytes: include_bytes!({:?}), gzipped: {} }}),\n",
            rel, inc_path, gz
        ));
    }

    code.push_str("\t\t_ => None,\n\t}\n}\n");
    // 전용 화면이 글꼴(D2Coding)처럼 해시 붙은 파일 이름을 찾을 때 쓴다. 웹 동작과는 무관.
    code.push_str("#[allow(dead_code)]\npub const ASSET_PATHS: &[&str] = &[\n");
    for (rel, _) in &files {
        code.push_str(&format!("\t{:?},\n", rel));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("embedded_assets.rs"), code).unwrap();
}
