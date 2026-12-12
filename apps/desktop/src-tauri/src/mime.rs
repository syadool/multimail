//! RFC 822 parsing (incoming) and building (outgoing). All providers exchange
//! raw MIME with this module so rendering and composing behave identically.

use lettre::message::{header::ContentType, Mailbox, MultiPart, SinglePart};
use mail_parser::{Address as MpAddress, MessageParser, MimeHeaders};
use serde::{Deserialize, Serialize};

use crate::providers::{Address, OutgoingMessage, ProviderError};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AttachmentInfo {
    pub index: usize,
    pub filename: String,
    pub content_type: String,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedMessage {
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub from: Option<Address>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub subject: String,
    /// RFC 3339.
    pub date: Option<String>,
    pub text: Option<String>,
    /// Untrusted HTML. The UI sanitizes it and renders it in a sandboxed iframe.
    pub html: Option<String>,
    pub attachments: Vec<AttachmentInfo>,
}

fn convert_addrs(a: Option<&MpAddress>) -> Vec<Address> {
    let Some(a) = a else { return vec![] };
    a.iter()
        .filter_map(|addr| {
            addr.address().map(|email| Address {
                name: addr.name().map(str::to_string).filter(|n| !n.is_empty()),
                email: email.to_string(),
            })
        })
        .collect()
}

fn to_rfc3339(d: &mail_parser::DateTime) -> String {
    d.to_rfc3339()
}

pub fn parse(raw: &[u8]) -> Result<ParsedMessage, ProviderError> {
    let msg = MessageParser::default()
        .parse(raw)
        .ok_or_else(|| ProviderError::Protocol("unparseable message".into()))?;

    let attachments = msg
        .attachments()
        .enumerate()
        .map(|(index, part)| AttachmentInfo {
            index,
            filename: part.attachment_name().unwrap_or("attachment").to_string(),
            content_type: part
                .content_type()
                .map(|ct| match ct.subtype() {
                    Some(sub) => format!("{}/{}", ct.ctype(), sub),
                    None => ct.ctype().to_string(),
                })
                .unwrap_or_else(|| "application/octet-stream".into()),
            size: part.len(),
        })
        .collect();

    let references = match msg.references() {
        mail_parser::HeaderValue::Text(t) => vec![t.to_string()],
        mail_parser::HeaderValue::TextList(l) => l.iter().map(|s| s.to_string()).collect(),
        _ => vec![],
    };

    Ok(ParsedMessage {
        message_id: msg.message_id().map(str::to_string),
        in_reply_to: msg.in_reply_to().as_text().map(str::to_string),
        references,
        from: convert_addrs(msg.from()).into_iter().next(),
        to: convert_addrs(msg.to()),
        cc: convert_addrs(msg.cc()),
        subject: msg.subject().unwrap_or_default().to_string(),
        date: msg.date().map(to_rfc3339),
        text: msg.body_text(0).map(|t| t.into_owned()),
        html: msg.body_html(0).map(|t| t.into_owned()),
        attachments,
    })
}

/// Plain-text preview used in message lists.
pub fn snippet(parsed: &ParsedMessage, max_chars: usize) -> String {
    let source = parsed.text.as_deref().unwrap_or_default();
    let collapsed = source.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(max_chars).collect()
}

fn mailbox(a: &Address) -> Result<Mailbox, ProviderError> {
    let email = a
        .email
        .parse()
        .map_err(|e| ProviderError::Protocol(format!("invalid address {}: {e}", a.email)))?;
    Ok(Mailbox::new(a.name.clone(), email))
}

/// Build an RFC 822 message. Returns the raw bytes, ready for SMTP, Gmail
/// `messages.send` or Graph `sendMail` (MIME mode).
///
/// `keep_bcc` keeps the Bcc header: the Gmail and Graph APIs read recipients
/// from it and strip it before delivery. It must be `false` for SMTP, where the
/// envelope carries Bcc recipients and the header would leak them.
pub fn build(
    from: &Address,
    m: &OutgoingMessage,
    keep_bcc: bool,
) -> Result<Vec<u8>, ProviderError> {
    if m.to.is_empty() && m.cc.is_empty() && m.bcc.is_empty() {
        return Err(ProviderError::Protocol("no recipients".into()));
    }
    let mut b = lettre::Message::builder()
        .from(mailbox(from)?)
        .subject(m.subject.clone());
    if keep_bcc {
        b = b.keep_bcc();
    }
    for a in &m.to {
        b = b.to(mailbox(a)?);
    }
    for a in &m.cc {
        b = b.cc(mailbox(a)?);
    }
    for a in &m.bcc {
        b = b.bcc(mailbox(a)?);
    }
    if let Some(id) = &m.in_reply_to {
        b = b.in_reply_to(id.clone());
        let mut refs = m.references.clone();
        if !refs.contains(id) {
            refs.push(id.clone());
        }
        b = b.references(refs.join(" "));
    }
    let text = SinglePart::builder()
        .header(ContentType::TEXT_PLAIN)
        .body(m.body_text.clone());
    let message = match &m.body_html {
        Some(html) => b.multipart(
            MultiPart::alternative().singlepart(text).singlepart(
                SinglePart::builder()
                    .header(ContentType::TEXT_HTML)
                    .body(html.clone()),
            ),
        ),
        None => b.singlepart(text),
    }
    .map_err(|e| ProviderError::Protocol(e.to_string()))?;
    Ok(message.formatted())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &[u8] = b"From: =?UTF-8?B?5bGx55Sw5aSq6YOO?= <taro@example.jp>\r\n\
To: Alice <alice@example.com>, bob@example.com\r\n\
Subject: =?UTF-8?B?6KaL56mN44KC44KK44Gu5Lu2?=\r\n\
Date: Tue, 01 Dec 2026 09:00:00 +0900\r\n\
Message-ID: <abc@example.jp>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b1\"\r\n\
\r\n\
--b1\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
Hello   world\r\nsecond line\r\n\
--b1\r\n\
Content-Type: application/pdf; name=\"quote.pdf\"\r\n\
Content-Disposition: attachment; filename=\"quote.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\
\r\n\
JVBERi0xLjQK\r\n\
--b1--\r\n";

    #[test]
    fn parses_headers_body_and_attachments() {
        let p = parse(SAMPLE).unwrap();
        assert_eq!(p.subject, "見積もりの件");
        let from = p.from.clone().unwrap();
        assert_eq!(from.email, "taro@example.jp");
        assert_eq!(from.name.as_deref(), Some("山田太郎"));
        assert_eq!(p.to.len(), 2);
        assert_eq!(p.message_id.as_deref(), Some("abc@example.jp"));
        assert!(p.date.clone().unwrap().starts_with("2026-12-01T09:00:00"));
        assert_eq!(p.attachments.len(), 1);
        assert_eq!(p.attachments[0].filename, "quote.pdf");
        assert_eq!(p.attachments[0].content_type, "application/pdf");
        assert_eq!(snippet(&p, 20), "Hello world second l");
    }

    #[test]
    fn builds_reply_that_round_trips() {
        let from = Address {
            name: Some("Me".into()),
            email: "me@example.com".into(),
        };
        let out = OutgoingMessage {
            to: vec![Address {
                name: None,
                email: "you@example.com".into(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: "Re: 見積もり".into(),
            body_text: "ありがとうございます".into(),
            body_html: None,
            in_reply_to: Some("<abc@example.jp>".into()),
            references: vec![],
        };
        let raw = build(&from, &out, false).unwrap();
        let p = parse(&raw).unwrap();
        assert_eq!(p.subject, "Re: 見積もり");
        assert_eq!(p.text.unwrap().trim(), "ありがとうございます");
        assert_eq!(p.in_reply_to.as_deref(), Some("abc@example.jp"));
        assert_eq!(p.from.unwrap().email, "me@example.com");
    }

    #[test]
    fn bcc_header_only_when_kept() {
        let from = Address {
            name: None,
            email: "me@example.com".into(),
        };
        let out = OutgoingMessage {
            to: vec![Address {
                name: None,
                email: "to@example.com".into(),
            }],
            bcc: vec![Address {
                name: None,
                email: "hidden@example.com".into(),
            }],
            subject: "x".into(),
            body_text: "x".into(),
            ..Default::default()
        };
        let has_bcc = |raw: Vec<u8>| {
            String::from_utf8(raw)
                .unwrap()
                .contains("hidden@example.com")
        };
        assert!(!has_bcc(build(&from, &out, false).unwrap()));
        assert!(has_bcc(build(&from, &out, true).unwrap()));
    }

    #[test]
    fn rejects_no_recipients() {
        let from = Address {
            name: None,
            email: "me@example.com".into(),
        };
        let out = OutgoingMessage {
            to: vec![],
            cc: vec![],
            bcc: vec![],
            subject: "x".into(),
            body_text: "x".into(),
            body_html: None,
            in_reply_to: None,
            references: vec![],
        };
        assert!(build(&from, &out, false).is_err());
    }
}
