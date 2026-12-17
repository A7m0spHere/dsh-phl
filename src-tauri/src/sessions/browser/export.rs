//! Prepared local text preview only. No filesystem/clipboard write is
//! offered here. The UI must let the user review/edit the final payload before
//! an explicit save/copy. This is heuristic filtering, not anonymization.
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use super::{message_blocks, read_events, resolve_browser_artifact, ReadGuard};
use crate::paths::PhlState;

const MAX_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_LINE_BYTES: usize = 8 * 1024;
const HIDDEN: &str = "[疑似敏感内容已隐藏]";

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreview {
    text: String,
    partial: bool,
    redacted_lines: usize,
}

#[derive(Default)]
struct Filter {
    fenced: Option<(u8, usize)>,
    pem: bool,
    sensitive_assignment: bool,
}

impl Filter {
    /// Remove whole lines, not just matched substrings. This avoids leaking
    /// adjacent values and makes omissions visible to the reviewer.
    fn hide(&mut self, line: &str) -> bool {
        let trimmed = line
            .trim_start()
            .trim_start_matches(|c: char| c == '>' || c.is_ascii_whitespace());
        let mut bytes = trimmed.bytes();
        let first = bytes.next();
        let fence = match first {
            Some(first @ (b'`' | b'~')) => {
                let len = 1 + bytes.take_while(|&b| b == first).count();
                (len >= 3).then_some((first, len))
            }
            _ => None,
        };
        if let Some((previous, min)) = self.fenced {
            if fence.is_some_and(|(first, n)| {
                first == previous && n >= min && trimmed[n..].trim().is_empty()
            }) {
                self.fenced = None;
            }
            return true;
        }
        if fence.is_some() {
            self.fenced = fence;
            return true;
        }
        // Do not retain unusually long unreviewable lines.
        if line.len() > MAX_LINE_BYTES {
            return true;
        }
        let lower = line.to_lowercase();
        if self.pem {
            if lower.contains("-----end ") {
                self.pem = false;
            }
            return true;
        }
        if lower.contains("-----begin ") {
            if !lower.contains("-----end ") {
                self.pem = true;
            }
            return true;
        }
        if self.sensitive_assignment && !line.trim().is_empty() {
            self.sensitive_assignment = false;
            return true;
        }
        let has_bidi_or_control = line.chars().any(|c| {
            (c.is_control() && c != '\t')
                || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        });
        let sensitive = [
            "api key",
            "apikey",
            "api_key",
            "api-key",
            "authorization",
            "bearer ",
            "token",
            "session-",
            "session id",
            "project id",
            "workspace id",
            "secret",
            "password",
            "passwd",
            "credential",
            "private key",
            "cookie",
            "access key",
            "access_key",
            "client_id",
            "client id",
            "identity number",
            "密钥",
            "密码",
            "口令",
            "凭据",
            "手机号",
            "身份证",
            "学号",
            "住址",
            "账号",
            "www.",
        ]
        .iter()
        .any(|needle| lower.contains(needle));
        if sensitive
            && trimmed
                .trim_end()
                .chars()
                .last()
                .is_some_and(|c| matches!(c, ':' | '：' | '='))
        {
            // Conservatively hide the following nonempty line of a pasted
            // key/value field whose value may be on a separate line.
            self.sensitive_assignment = true;
        }
        let divider = |c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_');
        let opaque = lower.split(divider).any(|part| {
            part.len() >= 20
                || ["sk-", "ghp_", "gho_", "github_pat_", "xoxb-", "xoxp-"]
                    .iter()
                    .any(|prefix| part.starts_with(prefix))
        });
        // Paths, links, handles, inline code, IPs and phone/ID-like lines are
        // intentionally over-filtered. This does not promise to recognize
        // addresses, names, novel secret formats, or all obfuscated data.
        let attachment_name = lower
            .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'))
            .any(|part| {
                part.rsplit_once('.').is_some_and(|(stem, suffix)| {
                    !stem.is_empty()
                        && matches!(
                            suffix,
                            "pdf"
                                | "doc"
                                | "docx"
                                | "xls"
                                | "xlsx"
                                | "ppt"
                                | "pptx"
                                | "txt"
                                | "md"
                                | "png"
                                | "jpg"
                                | "jpeg"
                                | "gif"
                                | "webp"
                                | "zip"
                                | "tar"
                                | "gz"
                                | "csv"
                                | "json"
                                | "jsonl"
                                | "key"
                                | "pem"
                        )
                })
            });
        has_bidi_or_control
            || sensitive
            || attachment_name
            || opaque
            || line.contains(['/', '\\', '@', '`', '<', '>'])
            || has_number_identifier(line)
    }
}

fn has_number_identifier(line: &str) -> bool {
    let mut digits = 0;
    let mut dots = 0;
    for c in line.chars() {
        match c {
            '0'..='9' | '０'..='９' => digits += 1,
            '.' if digits > 0 => dots += 1,
            ' ' | '-' | '(' | ')' | '+' | '\u{a0}' if digits > 0 => {}
            _ => {
                digits = 0;
                dots = 0;
            }
        }
        if digits >= 7 || (dots >= 3 && digits >= 4) {
            return true;
        }
    }
    false
}

fn project_export(body: &str, partial: bool) -> ExportPreview {
    let mut out = ExportPreview {
        partial,
        ..Default::default()
    };
    // Keep state across adjacent blocks/messages so split PEM or code
    // delimiters cannot leak content when a producer divides text.
    let mut filter = Filter::default();
    'events: for line in body.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            out.partial = true;
            continue;
        };
        let (role, blocks) = match message_blocks(&row) {
            Ok(Some(message)) => message,
            Ok(None) => continue,
            Err(()) => {
                out.partial = true;
                continue;
            }
        };
        let mut first = true;
        // Join neighboring text blocks before deciding on sensitive lines so
        // a keyword or path split by stream/block boundaries is still seen.
        // The decoded log itself is bounded in read_events.
        let combined: String = blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect();
        for line in combined.lines() {
            let hidden = filter.hide(line);
            let line = if hidden { HIDDEN } else { line };
            if first && line.trim().is_empty() {
                continue;
            }
            let title = if first {
                if role == "user" {
                    "\n【用户】\n"
                } else {
                    "\n【助手】\n"
                }
            } else {
                ""
            };
            if out.text.len() + title.len() + line.len() + 1 > MAX_PREVIEW_BYTES {
                out.partial = true;
                break 'events;
            }
            out.text.push_str(title);
            out.text.push_str(line);
            out.text.push('\n');
            out.redacted_lines += usize::from(hidden);
            first = false;
        }
    }
    out.text = out.text.trim_start().to_owned();
    out
}

#[tauri::command]
pub async fn session_browser_export_preview(
    state: State<'_, PhlState>,
    instance_id: String,
    project: String,
    session_dir: String,
) -> Result<ExportPreview, String> {
    let guard = ReadGuard::claim()?;
    let root = state.root();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let artifact = resolve_browser_artifact(&root, &instance_id, &project, &session_dir)?;
        let (body, partial) = read_events(&artifact)
            .map_err(|_| String::from("无法预览此日志，可能超出读取上限或格式不受支持"))?;
        Ok(project_export(&body, partial))
    })
    .await
    .map_err(|_| String::from("会话导出预览任务未完成"))?
}

#[cfg(test)]
mod tests;
