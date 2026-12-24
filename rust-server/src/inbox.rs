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

/// Longest file name (bytes) the inbox creates; most file systems stop at 255.
const MAX_NAME_BYTES: usize = 200;

/// `name` cut to at most [`MAX_NAME_BYTES`] bytes: the stem is shortened on a character
/// boundary and the extension stays.
fn fit_name(name: &str) -> String {
    if name.len() <= MAX_NAME_BYTES {
        return name.to_string();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && name.len() - i < 32 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    let mut end = MAX_NAME_BYTES.saturating_sub(ext.len()).min(stem.len());
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    let stem = stem[..end].trim_end_matches(['.', ' ']);
    format!("{stem}{ext}")
}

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
        .map(|n| {
            // The counter must survive the length cut, or the same name would repeat forever.
            let suffix = format!(" ({n}){ext}");
            let room = MAX_NAME_BYTES.saturating_sub(suffix.len()).min(stem.len());
            let mut end = room;
            while !stem.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}{suffix}", &stem[..end])
        })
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
        Ok(m) if m.file_type().is_symlink() => Err(crate::tr!("받은 파일 폴더가 바로가기(링크)입니다.", "The inbox folder is a link.")),
        Ok(m) if !m.is_dir() => Err(crate::tr!("받은 파일 폴더 자리에 파일이 있습니다.", "A file is in the way of the inbox folder.")),
        Ok(_) => Ok(dir),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(&dir).map_err(|e| crate::tr!("받은 파일 폴더를 만들 수 없습니다: {e}", "Can't create the inbox folder: {e}"))?;
            Ok(dir)
        }
        Err(e) => Err(crate::tr!("받은 파일 폴더를 읽을 수 없습니다: {e}", "Can't read the inbox folder: {e}")),
    }
}

/// Checks `name` against the strict new-name rules inside the inbox (symlinks, reserved names…).
fn check_name(root: &Path, name: &str) -> Result<(), String> {
    resolve_new_file_path(&format!("{INBOX_DIR}/{name}"), root)
        .map(|_| ())
        .map_err(|_| crate::tr!("'{name}' 이름은 라이브러리에서 쓸 수 없습니다.", "The name '{name}' can't be used in the library."))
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
                    return Err(crate::tr!("파일을 쓸 수 없습니다: {e}", "Can't write the file: {e}"));
                }
                applog::info("inbox", &format!("added {}", path.display()));
                return Ok(format!("{INBOX_DIR}/{name}"));
            }
            // Someone took the name between the look and the create: next counter.
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(crate::tr!("파일을 만들 수 없습니다: {e}", "Can't create the file: {e}")),
        }
    }
}

/// Copies `src` into the inbox under a safe, free name; returns the library-relative path.
pub fn import_file(root: &Path, src: &Path, wanted_name: &str) -> Result<String, String> {
    let name = fit_name(&clean_segment(wanted_name));
    if name.is_empty() || FileKind::from_name(&name).is_none() {
        return Err(crate::tr!("이 종류의 파일은 라이브러리에 넣을 수 없습니다.", "This kind of file can't be added to the library."));
    }
    check_name(root, &name)?;
    let mut input = fs::File::open(src).map_err(|e| crate::tr!("파일을 읽을 수 없습니다: {e}", "Can't read the file: {e}"))?;
    if !input.metadata().map(|m| m.is_file()).unwrap_or(false) {
        return Err(crate::tr!("일반 파일이 아닙니다.", "Not a regular file."));
    }
    create_unique(root, &name, |out| io::copy(&mut input, out).map(|_| ()))
}

/// Writes shared text as a new note; the name comes from the title hint, else the first
/// non-empty line (40 characters at most), else "공유한 글 <date>".
pub fn import_text(root: &Path, title_hint: &str, text: &str) -> Result<String, String> {
    let body = text.replace("\r\n", "\n").replace('\r', "\n");
    let first_line = body.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    // No request language here: the server's current language (Korean until a request says English).
    let fallback = crate::tr!("공유한 글 {}", "Shared text {}", chrono::Local::now().format("%Y-%m-%d %H%M"));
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
    fn failed_copy_leaves_no_file_behind() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        let r = create_unique(&root, "half.pdf", |f| {
            f.write_all(b"some bytes")?;
            Err(io::Error::new(io::ErrorKind::Other, "reader broke"))
        });
        assert!(r.is_err());
        assert_eq!(fs::read_dir(root.join(INBOX_DIR)).unwrap().count(), 0);
        // A folder as the source is refused before anything is created.
        let dir_src = t.0.join("a-folder");
        fs::create_dir_all(&dir_src).unwrap();
        assert!(import_file(&root, &dir_src, "d.pdf").is_err());
        assert_eq!(fs::read_dir(root.join(INBOX_DIR)).unwrap().count(), 0);
    }

    #[test]
    fn long_names_are_cut_on_a_char_boundary() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        let src = t.0.join("x");
        w(&src, b"x");
        let wanted = format!("{}.pdf", "가".repeat(100)); // 304 bytes
        assert!(wanted.len() > 300);
        let rel = import_file(&root, &src, &wanted).unwrap();
        let name = rel.strip_prefix(&format!("{INBOX_DIR}/")).unwrap();
        assert!(name.len() <= 200 && name.ends_with(".pdf"), "{} {name}", name.len());
        assert!(name.starts_with("가") && root.join(&rel).is_file());
        // A second copy gets a counter and still fits.
        let rel2 = import_file(&root, &src, &wanted).unwrap();
        assert_ne!(rel, rel2);
        assert!(rel2.rsplit('/').next().unwrap().len() <= 200, "{rel2}");
    }

    #[test]
    fn import_text_falls_back_to_dated_name() {
        let t = TmpDir::new();
        let root = t.0.join("lib");
        fs::create_dir_all(&root).unwrap();
        for text in ["", "   \n\n", "..."] {
            let rel = import_text(&root, "", text).unwrap();
            // The language is process-wide: another test may have set English.
            assert!(
                (rel.starts_with(&format!("{INBOX_DIR}/공유한 글 ")) || rel.starts_with(&format!("{INBOX_DIR}/Shared text ")))
                    && rel.ends_with(".md"),
                "{rel}"
            );
        }
        // reserved Windows name falls through to the date name
        let rel = import_text(&root, "", "CON").unwrap();
        assert!(rel.contains("공유한 글") || rel.contains("Shared text"), "{rel}");
    }
}
