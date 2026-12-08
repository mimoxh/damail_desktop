//! RFC 6068 compliant `mailto:` URI parser.

use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailtoPayload {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub body: String,
}

impl MailtoPayload {
    pub fn is_empty(&self) -> bool {
        self.to.is_empty()
            && self.cc.is_empty()
            && self.bcc.is_empty()
            && self.subject.is_empty()
            && self.body.is_empty()
    }
}

/// Decode percent-encoded UTF-8 according to RFC 6068.
/// Note: in RFC 6068, `+` is literal unless percent-encoded (`%20` is space).
fn decode_component(raw: &str) -> String {
    percent_decode_str(raw).decode_utf8_lossy().into_owned()
}

fn push_addresses(target: &mut Vec<String>, raw_list: &str) {
    let decoded = decode_component(raw_list);
    for part in decoded.split([',', ';']) {
        let addr = part.trim();
        if addr.is_empty() {
            continue;
        }
        // Basic hygiene: drop control characters to prevent header injection
        if addr.chars().any(|c| c.is_control()) {
            continue;
        }
        if !target.iter().any(|existing| existing.eq_ignore_ascii_case(addr)) {
            target.push(addr.to_string());
        }
    }
}

/// Parse a `mailto:` URI (RFC 6068) into structured recipients, subject, and body.
/// Returns `None` if the input does not begin with `mailto:` (case-insensitive).
pub fn parse_mailto(uri: &str) -> Option<MailtoPayload> {
    let trimmed = uri.trim();
    if trimmed.len() < 7 || !trimmed[..7].eq_ignore_ascii_case("mailto:") {
        return None;
    }

    let rest = &trimmed[7..];
    let (addr_part, query_part) = match rest.split_once('?') {
        Some((a, q)) => (a, Some(q)),
        None => (rest, None),
    };

    let mut payload = MailtoPayload::default();
    push_addresses(&mut payload.to, addr_part);

    if let Some(query) = query_part {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (raw_key, raw_val) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => (pair, ""),
            };
            let key = decode_component(raw_key).trim().to_ascii_lowercase();
            match key.as_str() {
                "to" => push_addresses(&mut payload.to, raw_val),
                "cc" => push_addresses(&mut payload.cc, raw_val),
                "bcc" => push_addresses(&mut payload.bcc, raw_val),
                "subject" => {
                    let val = decode_component(raw_val).replace(['\r', '\n'], " ");
                    payload.subject = val;
                }
                "body" => {
                    let val = decode_component(raw_val);
                    if payload.body.is_empty() {
                        payload.body = val;
                    } else {
                        payload.body.push('\n');
                        payload.body.push_str(&val);
                    }
                }
                _ => {}
            }
        }
    }

    Some(payload)
}

/// Scan command-line arguments and return the first valid `mailto:` payload, if any.
pub fn extract_mailto_from_args<I, S>(args: I) -> Option<MailtoPayload>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for arg in args {
        if let Some(parsed) = parse_mailto(arg.as_ref()) {
            return Some(parsed);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_simple_and_multi_recipient_mailto() {
        let p = parse_mailto(
            "mailto:alice@example.com,bob@example.com?cc=carol@example.com;dave@example.com&bcc=sec@example.com&subject=Hello%20World&body=Line%201%0ALine%202",
        )
        .unwrap();
        assert_eq!(p.to, vec!["alice@example.com", "bob@example.com"]);
        assert_eq!(p.cc, vec!["carol@example.com", "dave@example.com"]);
        assert_eq!(p.bcc, vec!["sec@example.com"]);
        assert_eq!(p.subject, "Hello World");
        assert_eq!(p.body, "Line 1\nLine 2");
    }

    #[test]
    fn parse_chinese_percent_encoded_and_case_insensitive_scheme() {
        let p = parse_mailto(
            "MAILTO:test%2Btag@example.com?TO=extra@example.com&Subject=%E6%B5%8B%E8%AF%95%E4%B8%BB%E9%A2%98&Body=%E4%BD%A0%E5%A5%BD%EF%BC%8CDaMail%21",
        )
        .unwrap();
        assert_eq!(p.to, vec!["test+tag@example.com", "extra@example.com"]);
        assert_eq!(p.subject, "测试主题");
        assert_eq!(p.body, "你好，DaMail!");
    }

    #[test]
    fn parse_empty_to_with_query_and_dedupes() {
        let p = parse_mailto("mailto:?to=a@b.com,A@B.COM&subject=Hi%0D%0AInjected").unwrap();
        assert_eq!(p.to, vec!["a@b.com"]);
        assert_eq!(p.subject, "Hi  Injected");
    }

    #[test]
    fn rejects_non_mailto_uris() {
        assert!(parse_mailto("https://example.com").is_none());
        assert!(parse_mailto("mail:test@example.com").is_none());
        assert!(extract_mailto_from_args(["damail-desktop.exe", "--minimized"]).is_none());
        assert!(
            extract_mailto_from_args(["damail-desktop.exe", "mailto:hi@damail.app"]).is_some()
        );
    }
}
