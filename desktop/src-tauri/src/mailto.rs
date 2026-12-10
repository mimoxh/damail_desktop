//! RFC 6068 compliant `mailto:` URI parser.
//! Re-exported from shared `damail-core` crate.

pub use damail_core::mailto::*;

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
    }
}
