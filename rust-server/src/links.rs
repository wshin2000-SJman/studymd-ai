//! `GET /api/notes/links`: every note's `[[wikilink]]` targets, with line and snippet.
//! Which note a target means is decided in the frontend (`utils/wikiLink.ts`); the server
//! only lists the raw targets.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, RwLock};

use crate::notes::{notes_root, scan_markdown_files, MAX_NOTE_BYTES};
use crate::server::AppState;

const SNIPPET_CHARS: usize = 140;
/// Links kept per note: a generated index note with a link on every line must not make the
/// response (fetched again after every save) tens of megabytes.
pub(crate) const MAX_LINKS_PER_NOTE: usize = 1000;
/// Links in one response, all notes together.
const MAX_LINKS_TOTAL: usize = 200_000;

#[derive(Debug, Clone, Serialize)]
pub struct WikiLinkRef {
    /// Text before `|`, trimmed (may hold a folder path and a `#heading`).
    pub target: String,
    /// 1-based line number.
    pub line: usize,
    /// The trimmed line, at most 140 characters.
    pub snippet: String,
}

#[derive(Debug, Serialize)]
pub struct NoteLinks {
    pub path: String,
    pub links: Vec<WikiLinkRef>,
}

#[derive(Debug, Serialize)]
pub struct NoteLinksResponse {
    pub notes: Vec<NoteLinks>,
    pub truncated: bool,
}

#[derive(Clone)]
pub struct CachedLinks {
    mtime_ns: u128,
    size: u64,
    links: Arc<Vec<WikiLinkRef>>,
}

pub type LinksCache = RwLock<HashMap<String, CachedLinks>>;

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

/// An opening code fence (same rules as `computeFenceIds` in the frontend): up to 3 spaces,
/// 3+ backticks or tildes, and a backtick fence has no backtick in its info string.
fn fence_open(line: &str) -> Option<(u8, usize)> {
    let indent = indent_of(line);
    if indent > 3 {
        return None;
    }
    let rest = &line.as_bytes()[indent..];
    let ch = *rest.first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let n = rest.iter().take_while(|c| **c == ch).count();
    if n < 3 || (ch == b'`' && rest[n..].contains(&b'`')) {
        return None;
    }
    Some((ch, n))
}

fn fence_closes(line: &str, ch: u8, len: usize) -> bool {
    let indent = indent_of(line);
    if indent > 3 {
        return false;
    }
    let rest = &line.as_bytes()[indent..];
    let n = rest.iter().take_while(|c| **c == ch).count();
    n >= len && rest[n..].iter().all(|c| *c == b' ' || *c == b'\t')
}

/// The line with every inline code span (matching backtick runs) turned into spaces.
fn blank_inline_code(line: &str) -> String {
    let b = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'`' {
            let ch = line[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let run = b[i..].iter().take_while(|c| **c == b'`').count();
        // Find a closing run of exactly the same length.
        let mut j = i + run;
        let mut close = None;
        while j < b.len() {
            if b[j] == b'`' {
                let r = b[j..].iter().take_while(|c| **c == b'`').count();
                if r == run {
                    close = Some(j + r);
                    break;
                }
                j += r;
            } else {
                j += 1;
            }
        }
        match close {
            Some(end) => {
                out.extend(line[i..end].chars().map(|_| ' '));
                i = end;
            }
            None => {
                out.push_str(&line[i..i + run]);
                i += run;
            }
        }
    }
    out
}

/// Every `[[target]]` / `[[target|shown]]` outside code fences and inline code, a target once per
/// line. Stops after `MAX_LINKS_PER_NOTE + 1`, so the caller can tell the note was cut.
pub fn extract_wiki_links(text: &str) -> Vec<WikiLinkRef> {
    let text = text.trim_start_matches('\u{feff}');
    let mut out = Vec::new();
    let mut fence: Option<(u8, usize)> = None;
    for (idx, line) in text.lines().enumerate() {
        if let Some((ch, len)) = fence {
            if fence_closes(line, ch, len) {
                fence = None;
            }
            continue;
        }
        if let Some(open) = fence_open(line) {
            fence = Some(open);
            continue;
        }
        if !line.contains("[[") {
            continue;
        }
        let clean = blank_inline_code(line);
        let mut on_line: HashSet<&str> = HashSet::new();
        let mut from = 0;
        while let Some(p) = clean[from..].find("[[").map(|p| p + from) {
            let inner_start = p + 2;
            let Some(q) = clean[inner_start..].find("]]").map(|q| q + inner_start) else {
                break;
            };
            let inner = &clean[inner_start..q];
            if inner.contains('[') || inner.contains(']') {
                from = p + 1;
                continue;
            }
            from = q + 2;
            let target = inner.split('|').next().unwrap_or("").trim();
            if target.is_empty() || !on_line.insert(target) {
                continue;
            }
            out.push(WikiLinkRef {
                target: target.to_string(),
                line: idx + 1,
                snippet: line.trim().chars().take(SNIPPET_CHARS).collect(),
            });
            if out.len() > MAX_LINKS_PER_NOTE {
                return out;
            }
        }
    }
    out
}

/// Links of every note under `root`, read again only when a file's mtime or size changed.
/// `truncated` is also set when a note had more than `MAX_LINKS_PER_NOTE` links or the response
/// reached `MAX_LINKS_TOTAL`.
pub fn collect_links(root: &Path, cache: &LinksCache) -> NoteLinksResponse {
    collect_links_up_to(root, cache, MAX_LINKS_TOTAL)
}

fn collect_links_up_to(root: &Path, cache: &LinksCache, max_total: usize) -> NoteLinksResponse {
    let (notes, mut truncated) = scan_markdown_files(root);
    let mut total = 0usize;
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for note in &notes {
        if note.size as usize > MAX_NOTE_BYTES {
            continue;
        }
        let target = root.join(&note.path);
        let key = target.to_string_lossy().to_string();
        seen.insert(key.clone());
        let cached = cache
            .read()
            .ok()
            .and_then(|g| g.get(&key).cloned())
            .filter(|c| c.mtime_ns == note.mtime_ns && c.size == note.size);
        let links = match cached {
            Some(c) => c.links,
            None => {
                // A note that can't be read now (offline cloud file, no permission) has no links
                // this time and is not remembered, so it is read again next time (S-L3).
                if crate::notes::is_dataless(&target) {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(&target) else { continue };
                let links = Arc::new(extract_wiki_links(&raw));
                if let Ok(mut g) = cache.write() {
                    g.insert(
                        key,
                        CachedLinks { mtime_ns: note.mtime_ns, size: note.size, links: Arc::clone(&links) },
                    );
                }
                links
            }
        };
        if links.is_empty() || total >= max_total {
            truncated |= !links.is_empty();
            continue;
        }
        let keep = links.len().min(MAX_LINKS_PER_NOTE).min(max_total - total);
        truncated |= keep < links.len();
        total += keep;
        result.push(NoteLinks { path: note.path.clone(), links: links[..keep].to_vec() });
    }
    if let Ok(mut g) = cache.write() {
        g.retain(|k, _| seen.contains(k));
    }
    NoteLinksResponse { notes: result, truncated }
}

pub async fn get_note_links(State(state): State<Arc<AppState>>) -> Response {
    let root = notes_root(&state).await;
    let cache = Arc::clone(&state.links_cache);
    let res = tokio::task::spawn_blocking(move || collect_links(&root, &cache))
        .await
        .unwrap_or(NoteLinksResponse { notes: Vec::new(), truncated: false });
    Json(res).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn targets(text: &str) -> Vec<String> {
        extract_wiki_links(text).into_iter().map(|l| l.target).collect()
    }

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mtl-links-{tag}-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn basic() {
        let links = extract_wiki_links("a [[b]] c\n[[x/y|Y]]");
        assert_eq!(links.iter().map(|l| l.target.as_str()).collect::<Vec<_>>(), ["b", "x/y"]);
        assert_eq!(links.iter().map(|l| l.line).collect::<Vec<_>>(), [1, 2]);
        assert_eq!(links[0].snippet, "a [[b]] c");
    }

    #[test]
    fn skips_code() {
        assert_eq!(targets("```\n[[a]]\n```\n`[[b]]` [[c]]\n~~~~\n[[d]]\n~~~~"), ["c"]);
        // a longer closing fence closes; a shorter one doesn't
        assert_eq!(targets("````\n```\n[[a]]\n````\n[[b]]"), ["b"]);
        // unclosed fence runs to the end
        assert!(targets("```\n[[a]]").is_empty());
        // double-backtick inline code
        assert_eq!(targets("``[[a]]`` [[b]]"), ["b"]);
    }

    #[test]
    fn empty_and_unclosed() {
        assert!(targets("[[ ]] [[a").is_empty());
        assert_eq!(targets("[[a]][[b]]"), ["a", "b"]);
        assert_eq!(targets("[[ spaced name ]]"), ["spaced name"]);
    }

    #[test]
    fn bom_and_crlf() {
        let links = extract_wiki_links("\u{feff}x [[a]]\r\ny");
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].line, 1);
        assert_eq!(links[0].snippet, "x [[a]]");
    }

    #[test]
    fn long_snippet_is_cut() {
        let line = format!("{} [[a]]", "가".repeat(200));
        let links = extract_wiki_links(&line);
        assert_eq!(links[0].snippet.chars().count(), 140);
    }

    #[test]
    fn collect_uses_cache_and_sees_changes() {
        let root = temp_root("collect");
        fs::create_dir_all(root.join("f")).unwrap();
        fs::write(root.join("a.md"), "[[b]]").unwrap();
        fs::write(root.join("f/b.md"), "no links").unwrap();
        let cache = LinksCache::default();

        let first = collect_links(&root, &cache);
        assert!(!first.truncated);
        assert_eq!(first.notes.len(), 1);
        assert_eq!(first.notes[0].path, "a.md");
        assert_eq!(first.notes[0].links[0].target, "b");
        assert_eq!(cache.read().unwrap().len(), 2);

        // b gains a link (different size, so the cache entry is stale)
        fs::write(root.join("f/b.md"), "see [[a]] here").unwrap();
        let second = collect_links(&root, &cache);
        let mut paths: Vec<_> = second.notes.iter().map(|n| n.path.clone()).collect();
        paths.sort();
        assert_eq!(paths, ["a.md", "f/b.md"]);

        // a deleted note drops out of the cache
        fs::remove_file(root.join("a.md")).unwrap();
        let third = collect_links(&root, &cache);
        assert_eq!(third.notes.len(), 1);
        assert_eq!(cache.read().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn same_target_on_a_line_counts_once() {
        assert_eq!(targets("[[a]] and [[a|A]] and [[b]]\n[[a]]"), ["a", "b", "a"]);
    }

    #[test]
    fn caps_links_per_note_and_in_total() {
        let root = temp_root("caps");
        let many: String = (0..MAX_LINKS_PER_NOTE + 500).map(|i| format!("[[n{i}]]\n")).collect();
        fs::write(root.join("big.md"), &many).unwrap();
        fs::write(root.join("small.md"), "[[x]]\n[[y]]").unwrap();
        let cache = LinksCache::default();

        let all = collect_links(&root, &cache);
        let big = all.notes.iter().find(|n| n.path == "big.md").unwrap();
        assert_eq!(big.links.len(), MAX_LINKS_PER_NOTE);
        assert!(all.truncated);

        let few = collect_links_up_to(&root, &cache, MAX_LINKS_PER_NOTE + 1);
        let total: usize = few.notes.iter().map(|n| n.links.len()).sum();
        assert!(total <= MAX_LINKS_PER_NOTE + 1);
        assert!(few.truncated);
        let _ = fs::remove_dir_all(&root);
    }

    // S-L3: an unreadable note is not remembered as "no links".
    #[cfg(unix)]
    #[test]
    fn unreadable_notes_are_read_again_later() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_root("unreadable");
        fs::write(root.join("a.md"), "[[b]]").unwrap();
        fs::set_permissions(root.join("a.md"), fs::Permissions::from_mode(0o000)).unwrap();
        let cache = LinksCache::default();
        let locked = fs::read(root.join("a.md")).is_err();
        let first = collect_links(&root, &cache);
        if locked {
            assert!(first.notes.is_empty());
            assert!(cache.read().unwrap().is_empty());
        }
        fs::set_permissions(root.join("a.md"), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(collect_links(&root, &cache).notes.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }
}
