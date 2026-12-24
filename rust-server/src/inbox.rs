//! The phone's inbox: files and text received from other apps land in `INBOX_DIR` inside the
//! library, with names that follow the strict new-name rules and never over an existing file.
//! Called from the Kotlin shell (JNI), not over HTTP.

use crate::applog;
use crate::notes::{resolve_new_file_path, FileKind};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub const INBOX_DIR: &str = "받은 파일";

/// `wanted`, or `stem (2).ext`, `stem (3).ext`… for the first name not taken (case-insensitive).
pub fn unique_name(dir: &Path, wanted: &str) -> String {
    let taken: HashSet<String> = fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_lowercase()).collect())
        .unwrap_or_default();
    if !taken.contains(&wanted.to_lowercase()) {
        return wanted.to_string();
    }
    let (stem, ext) = match wanted.rfind('.') {
        Some(i) if i > 0 => (&wanted[..i], &wanted[i..]),
        _ => (wanted, ""),
    };
    (2u32..)
        .map(|n| format!("{stem} ({n}){ext}"))
        .find(|c| !taken.contains(&c.to_lowercase()))
        .expect("counter space is not exhausted")
}

/// One file-name segment the strict rules accept: `/ \ : * ? " < > |` and control characters
/// become `_`, leading dots and spaces and trailing spaces and dots go.
fn clean_segment(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { '_' } else { c })
        .collect();
    replaced.trim_start_matches(['.', ' ']).trim_end_matches(['.', ' ']).to_string()
}

/// The inbox folder, created if missing; a link or a file in its place is refused.
fn ensure_inbox(root: &Path) -> Result<PathBuf, String> {
    let dir = root.join(INBOX_DIR);
    match fs::symlink_metadata(&dir) {
        Ok(m) if m.file_type().is_symlink() => Err("the inbox folder is a link".to_string()),
        Ok(m) if !m.is_dir() => Err("a file is in the way of the inbox folder".to_string()),
        Ok(_) => Ok(dir),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(&dir).map_err(|e| format!("can't create the inbox folder: {e}"))?;
            Ok(dir)
        }
        Err(e) => Err(format!("can't read the inbox folder: {e}")),
    }
}

/// Checks `name` against the strict new-name rules inside the inbox (symlinks, reserved names…).
fn check_name(root: &Path, name: &str) -> Result<(), String> {
    resolve_new_file_path(&format!("{INBOX_DIR}/{name}"), root)
        .map(|_| ())
        .map_err(|_| format!("the name '{name}' can't be used in the library"))
}

/// Creates a new file under a free name (never over an existing one) and fills it with `fill`;
/// a half-written file is removed again. Returns the library-relative path.
fn create_unique(root: &Path, wanted: &str, mut fill: impl FnMut(&mut fs::File) -> io::Result<()>) -> Result<String, String> {
    let dir = ensure_inbox(root)?;
    loop {
        let name = unique_name(&dir, wanted);
        check_name(root, &name)?;
        let path = dir.join(&name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                if let Err(e) = fill(&mut f).and_then(|_| f.sync_all()) {
                    drop(f);
                    let _ = fs::remove_file(&path);
                    applog::warn("inbox", &format!("writing {} failed: {e}", path.display()));
                    return Err(format!("can't write the file: {e}"));
                }
                applog::info("inbox", &format!("added {}", path.display()));
                return Ok(format!("{INBOX_DIR}/{name}"));
            }
            // Someone took the name between the look and the create: next counter.
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("can't create the file: {e}")),
        }
    }
}

/// Copies `src` into the inbox under a safe, free name; returns the library-relative path.
pub fn import_file(root: &Path, src: &Path, wanted_name: &str) -> Result<String, String> {
    let name = clean_segment(wanted_name);
    if name.is_empty() || FileKind::from_name(&name).is_none() {
        return Err("this kind of file can't be added to the library".to_string());
    }
    check_name(root, &name)?;
    let mut input = fs::File::open(src).map_err(|e| format!("can't read the file: {e}"))?;
    if !input.metadata().map(|m| m.is_file()).unwrap_or(false) {
        return Err("not a regular file".to_string());
    }
    create_unique(root, &name, |out| io::copy(&mut input, out).map(|_| ()))
}

/// Writes shared text as a new note; the name comes from the title hint, else the first
/// non-empty line (40 characters at most), else "공유한 글 <date>".
pub fn import_text(root: &Path, title_hint: &str, text: &str) -> Result<String, String> {
    let body = text.replace("\r\n", "\n").replace('\r', "\n");
    let first_line = body.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let fallback = format!("공유한 글 {}", chrono::Local::now().format("%Y-%m-%d %H%M"));
    let candidates = [title_hint, first_line.trim_start_matches('#')].map(|t| {
        let short: String = t.trim().chars().take(40).collect();
        clean_segment(&short)
    });
    let mut stem_choices: Vec<String> = candidates.into_iter().filter(|s| !s.is_empty()).collect();
    stem_choices.push(fallback);
    let stem = stem_choices
        .into_iter()
        .find(|s| check_name(root, &format!("{s}.md")).is_ok())
        .expect("the dated name is always valid");
    let mut data = body;
    if !data.ends_with('\n') {
        data.push('\n');
    }
    create_unique(root, &format!("{stem}.md"), |out| out.write_all(data.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::tests::TmpDir;

    fn w(p: &Path, b: &[u8]) {
        fs::write(p, b).unwrap();
    }

    #[test]
    fn unique_name_adds_counter() {
        let t = TmpDir::new();
        assert_eq!(unique_name(&t.0, "a.pdf"), "a.pdf");
        w(&t.0.join("a.pdf"), b"1");
        assert_eq!(unique_name(&t.0, "a.pdf"), "a (2).pdf");
        w(&t.0.join("A (2).PDF"), b"1");
        assert_eq!(unique_name(&t.0, "a.pdf"), "a (3).pdf");
        assert_eq!(unique_name(&t.0, "b"), "b");
        w(&t.0.join("b"), b"1");
        assert_eq!(unique_name(&t.0, "b"), "b (2)");
    }

    #[test]
    fn import_never_overwrites() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(root.join(INBOX_DIR)).unwrap();
        w(&root.join(INBOX_DIR).join("a.pdf"), b"old");
        let src = t.0.join("src.bin");
        w(&src, b"new");
        let rel = import_file(&root, &src, "a.pdf").unwrap();
        assert_eq!(rel, format!("{INBOX_DIR}/a (2).pdf"));
        assert_eq!(fs::read(root.join(INBOX_DIR).join("a.pdf")).unwrap(), b"old");
        assert_eq!(fs::read(root.join(rel)).unwrap(), b"new");
    }

    #[test]
    fn import_creates_inbox_and_refuses_bad_targets() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        let src = t.0.join("s.md");
        w(&src, b"x");
        assert_eq!(import_file(&root, &src, "s.md").unwrap(), format!("{INBOX_DIR}/s.md"));
        let root2 = t.0.join("lib2");
        fs::create_dir_all(&root2).unwrap();
        w(&root2.join(INBOX_DIR), b"a file");
        assert!(import_file(&root2, &src, "s.md").is_err());
        #[cfg(unix)]
        {
            let root3 = t.0.join("lib3");
            fs::create_dir_all(&root3).unwrap();
            std::os::unix::fs::symlink(&t.0, root3.join(INBOX_DIR)).unwrap();
            assert!(import_file(&root3, &src, "s.md").is_err());
        }
        assert!(import_file(&root, &t.0.join("missing.md"), "m.md").is_err());
    }

    #[test]
    fn import_refuses_unknown_extension() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        let src = t.0.join("x");
        w(&src, b"x");
        assert!(import_file(&root, &src, "x.exe").is_err());
        assert!(import_file(&root, &src, "noext").is_err());
        assert!(import_file(&root, &src, "x.exe.").is_err());
        assert!(!root.join(INBOX_DIR).join("x.exe").exists());
    }

    #[test]
    fn import_sanitizes_names() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        let src = t.0.join("x");
        w(&src, b"x");
        assert_eq!(import_file(&root, &src, "a/b:c.md").unwrap(), format!("{INBOX_DIR}/a_b_c.md"));
        assert_eq!(import_file(&root, &src, "..hid .md").unwrap(), format!("{INBOX_DIR}/hid .md"));
        assert_eq!(import_file(&root, &src, "q?\"<>|*.pdf").unwrap(), format!("{INBOX_DIR}/q______.pdf"));
        assert_eq!(import_file(&root, &src, "t.md . ").unwrap(), format!("{INBOX_DIR}/t.md"));
    }

    #[test]
    fn import_text_names_from_first_line() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        let rel = import_text(&root, "", "\n  \r\n# Hello: world\r\nsecond\r\n").unwrap();
        assert_eq!(rel, format!("{INBOX_DIR}/Hello_ world.md"));
        assert_eq!(fs::read_to_string(root.join(&rel)).unwrap(), "\n  \n# Hello: world\nsecond\n");
        let again = import_text(&root, "", "# Hello: world\n").unwrap();
        assert_eq!(again, format!("{INBOX_DIR}/Hello_ world (2).md"));
        let long = "가".repeat(60);
        let rel = import_text(&root, "", &long).unwrap();
        assert_eq!(rel, format!("{INBOX_DIR}/{}.md", "가".repeat(40)));
        let rel = import_text(&root, "My title", "body").unwrap();
        assert_eq!(rel, format!("{INBOX_DIR}/My title.md"));
    }

    #[test]
    fn import_text_falls_back_to_dated_name() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        for text in ["", "   \n\n", "..."] {
            let rel = import_text(&root, "", text).unwrap();
            assert!(rel.starts_with(&format!("{INBOX_DIR}/공유한 글 ")) && rel.ends_with(".md"), "{rel}");
        }
        // reserved Windows name falls through to the date name
        let rel = import_text(&root, "", "CON").unwrap();
        assert!(rel.contains("공유한 글"), "{rel}");
    }
}
