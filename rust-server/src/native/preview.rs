//! 간단한 미리보기(PR 1): 제목·문단·목록·코드 블록·가로줄. 나머지 문법은 원문 그대로 문단으로.

use std::ops::Range;

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

#[derive(Debug, Clone, PartialEq)]
pub struct Span {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Heading { level: u8, text: String, src: Range<usize> },
    Paragraph { spans: Vec<Span>, src: Range<usize> },
    ListItem { depth: u8, spans: Vec<Span>, src: Range<usize> },
    Code { lang: String, text: String, src: Range<usize> },
    Rule,
}

fn push_span(spans: &mut Vec<Span>, text: &str, bold: bool, italic: bool, code: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut() {
        if last.bold == bold && last.italic == italic && last.code == code {
            last.text.push_str(text);
            return;
        }
    }
    spans.push(Span { text: text.to_string(), bold, italic, code });
}

fn raw_paragraph(md: &str, src: Range<usize>) -> Block {
    let text = md[src.clone()].trim_end_matches(['\n', '\r']).to_string();
    Block::Paragraph {
        spans: vec![Span { text, bold: false, italic: false, code: false }],
        src,
    }
}

fn heading_level(l: HeadingLevel) -> u8 {
    match l {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

/// 노트 글을 미리보기 덩어리로 나눈다. 덩어리마다 원문 위치(`src`)를 함께 둔다.
pub fn preview_blocks(md: &str) -> Vec<Block> {
    let mut out = Vec::new();
    let mut spans: Vec<Span> = Vec::new();
    let (mut bold, mut italic) = (0u32, 0u32);
    // 지금 모으는 덩어리: 제목(수준, 시작 위치) / 목록 항목(깊이, 시작 위치) / 코드
    let mut heading: Option<(u8, Range<usize>)> = None;
    let mut items: Vec<Range<usize>> = Vec::new(); // 열린 목록 항목들(깊이 = 길이 - 1)
    let mut code: Option<(String, String, Range<usize>)> = None;
    let mut para: Option<Range<usize>> = None;
    // 표처럼 PR 1이 그리지 않는 덩어리: 끝날 때까지 건너뛰고 원문 그대로
    let mut raw_depth = 0u32;
    let mut raw_src: Option<Range<usize>> = None;

    let flush_item = |spans: &mut Vec<Span>, items: &[Range<usize>], out: &mut Vec<Block>| {
        if let Some(src) = items.last() {
            if !spans.is_empty() {
                out.push(Block::ListItem {
                    depth: (items.len() - 1).min(u8::MAX as usize) as u8,
                    spans: std::mem::take(spans),
                    src: src.clone(),
                });
            }
        }
    };

    for (ev, range) in Parser::new_ext(md, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH)
        .into_offset_iter()
    {
        if raw_depth > 0 {
            match ev {
                Event::Start(_) => raw_depth += 1,
                Event::End(_) => {
                    raw_depth -= 1;
                    if raw_depth == 0 {
                        if let Some(src) = raw_src.take() {
                            out.push(raw_paragraph(md, src));
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        match ev {
            Event::Start(Tag::Table(_) | Tag::HtmlBlock) => {
                raw_depth = 1;
                raw_src = Some(range);
            }
            Event::Start(Tag::Heading { level, .. }) => {
                heading = Some((heading_level(level), range));
                spans.clear();
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((level, src)) = heading.take() {
                    let text: String = spans.drain(..).map(|s| s.text).collect();
                    out.push(Block::Heading { level, text, src });
                }
            }
            Event::Start(Tag::Paragraph) => {
                if items.is_empty() {
                    para = Some(range);
                    spans.clear();
                }
            }
            Event::End(TagEnd::Paragraph) => {
                if items.is_empty() {
                    if let Some(src) = para.take() {
                        if !spans.is_empty() {
                            out.push(Block::Paragraph { spans: std::mem::take(&mut spans), src });
                        }
                    }
                } else {
                    // 느슨한 목록: 항목 안 문단 사이는 한 칸 띄움
                    push_span(&mut spans, " ", false, false, false);
                }
            }
            Event::Start(Tag::List(_)) => {
                // 항목 안에서 아래 목록이 시작되면 위 항목 글을 먼저 내보낸다.
                flush_item(&mut spans, &items, &mut out);
            }
            Event::Start(Tag::Item) => {
                items.push(range);
                spans.clear();
            }
            Event::End(TagEnd::Item) => {
                if let Some(last) = spans.last_mut() {
                    let trimmed = last.text.trim_end().len();
                    last.text.truncate(trimmed);
                }
                spans.retain(|s| !s.text.is_empty());
                flush_item(&mut spans, &items, &mut out);
                items.pop();
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => {
                        info.split_whitespace().next().unwrap_or("").to_string()
                    }
                    CodeBlockKind::Indented => String::new(),
                };
                code = Some((lang, String::new(), range));
            }
            Event::End(TagEnd::CodeBlock) => {
                if let Some((lang, text, src)) = code.take() {
                    out.push(Block::Code { lang, text, src });
                }
            }
            Event::Rule => out.push(Block::Rule),
            Event::Start(Tag::Strong) => bold += 1,
            Event::End(TagEnd::Strong) => bold = bold.saturating_sub(1),
            Event::Start(Tag::Emphasis) => italic += 1,
            Event::End(TagEnd::Emphasis) => italic = italic.saturating_sub(1),
            Event::Text(s) => {
                if let Some((_, text, _)) = code.as_mut() {
                    text.push_str(&s);
                } else {
                    push_span(&mut spans, &s, bold > 0, italic > 0, false);
                }
            }
            Event::Code(s) => push_span(&mut spans, &s, bold > 0, italic > 0, true),
            Event::SoftBreak => push_span(&mut spans, " ", bold > 0, italic > 0, false),
            Event::HardBreak => push_span(&mut spans, "\n", bold > 0, italic > 0, false),
            Event::Html(_) => {
                if items.is_empty() && heading.is_none() && para.is_none() {
                    out.push(raw_paragraph(md, range));
                }
            }
            Event::InlineHtml(s) => push_span(&mut spans, &s, bold > 0, italic > 0, false),
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_blocks_keep_source_ranges() {
        let md = "# 제목\n\n**굵게** 와 `코드`\n\n- 하나\n";
        let b = preview_blocks(md);
        assert!(matches!(&b[0], Block::Heading { level: 1, text, src } if text == "제목" && &md[src.clone()] == "# 제목\n"));
        assert!(matches!(&b[1], Block::Paragraph { spans, .. } if spans[0].bold && spans.iter().any(|s| s.code)));
        assert!(matches!(&b[2], Block::ListItem { depth: 0, .. }));
    }

    #[test]
    fn nested_lists_code_rule_and_tables() {
        let md = "- 위\n  - 아래\n\n```rust\nfn a() {}\n```\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
        let b = preview_blocks(md);
        assert!(matches!(&b[0], Block::ListItem { depth: 0, spans, .. } if spans[0].text == "위"));
        assert!(matches!(&b[1], Block::ListItem { depth: 1, spans, .. } if spans[0].text == "아래"));
        assert!(matches!(&b[2], Block::Code { lang, text, .. } if lang == "rust" && text == "fn a() {}\n"));
        assert!(matches!(&b[3], Block::Rule));
        // 표는 PR 1에서 원문 그대로
        assert!(matches!(&b[4], Block::Paragraph { spans, .. } if spans[0].text.starts_with("| a | b |")));
        assert_eq!(b.len(), 5);
    }
}
