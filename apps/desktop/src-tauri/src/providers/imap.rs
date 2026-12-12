//! Generic IMAP (receive) + SMTP (send) provider using password / app-password
//! authentication. Gmail and Outlook use their HTTP APIs instead.
//!
//! Message ids are `"{uidvalidity}:{uid}:{mailbox}"` so every operation can
//! locate the message without extra state. The sync cursor is
//! `"{uidvalidity}:{min_uid}:{max_uid}"`: the UID window we keep in sync.

use std::fmt::Debug;

use async_imap::types::{Fetch, Flag, NameAttribute};
use async_trait::async_trait;
use futures::TryStreamExt;
use lettre::{
    address::Envelope, transport::smtp::authentication::Credentials, AsyncSmtpTransport,
    AsyncTransport, Tokio1Executor,
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;

use super::{
    tls, Address, FlagUpdate, Folder, FolderRole, MailProvider, MessageSummary, OutgoingMessage,
    ProviderError, ProviderKind, Result, SyncBatch, SyncCursor,
};
use crate::accounts::{ImapSettings, Security};

/// How many of the newest messages to download on the first sync of a mailbox.
pub const INITIAL_WINDOW: u32 = 200;

trait Stream: AsyncRead + AsyncWrite + Unpin + Send + Debug {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + Debug> Stream for T {}
type Session = async_imap::Session<Box<dyn Stream>>;

pub struct ImapProvider {
    settings: ImapSettings,
    password: String,
}

fn proto<E: std::fmt::Display>(e: E) -> ProviderError {
    ProviderError::Protocol(e.to_string())
}

fn net<E: std::fmt::Display>(e: E) -> ProviderError {
    ProviderError::Network(e.to_string())
}

fn imap_err(e: async_imap::error::Error) -> ProviderError {
    match e {
        async_imap::error::Error::Io(e) => net(e),
        async_imap::error::Error::No(m) if m.to_ascii_uppercase().contains("AUTH") => {
            ProviderError::AuthRequired
        }
        other => proto(other),
    }
}

struct MessageRef<'a> {
    uid_validity: u32,
    uid: u32,
    mailbox: &'a str,
}

fn message_id(uid_validity: u32, uid: u32, mailbox: &str) -> String {
    format!("{uid_validity}:{uid}:{mailbox}")
}

fn parse_message_id(id: &str) -> Result<MessageRef<'_>> {
    let mut it = id.splitn(3, ':');
    let (Some(v), Some(u), Some(m)) = (it.next(), it.next(), it.next()) else {
        return Err(ProviderError::NotFound);
    };
    Ok(MessageRef {
        uid_validity: v.parse().map_err(|_| ProviderError::NotFound)?,
        uid: u.parse().map_err(|_| ProviderError::NotFound)?,
        mailbox: m,
    })
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
struct Cursor {
    uid_validity: u32,
    min_uid: u32,
    max_uid: u32,
}

impl Cursor {
    fn parse(c: &SyncCursor) -> Option<Cursor> {
        let s = c.0.as_deref()?;
        let mut it = s.split(':').map(|p| p.parse::<u32>().ok());
        Some(Cursor {
            uid_validity: it.next()??,
            min_uid: it.next()??,
            max_uid: it.next()??,
        })
    }

    fn to_sync(self) -> SyncCursor {
        SyncCursor(Some(format!(
            "{}:{}:{}",
            self.uid_validity, self.min_uid, self.max_uid
        )))
    }
}

fn role_of(name: &str, attrs: &[NameAttribute<'_>]) -> FolderRole {
    for a in attrs {
        match a {
            NameAttribute::Sent => return FolderRole::Sent,
            NameAttribute::Drafts => return FolderRole::Drafts,
            NameAttribute::Trash => return FolderRole::Trash,
            NameAttribute::Junk => return FolderRole::Spam,
            NameAttribute::Archive => return FolderRole::Archive,
            _ => {}
        }
    }
    if name.eq_ignore_ascii_case("INBOX") {
        return FolderRole::Inbox;
    }
    // Servers without SPECIAL-USE: fall back to common names.
    let leaf = name
        .rsplit(['/', '.'])
        .next()
        .unwrap_or(name)
        .to_lowercase();
    match leaf.as_str() {
        "sent" | "sent items" | "sent messages" | "送信済み" => FolderRole::Sent,
        "drafts" | "draft" | "下書き" => FolderRole::Drafts,
        "trash" | "deleted items" | "deleted messages" | "ゴミ箱" => FolderRole::Trash,
        "junk" | "spam" | "迷惑メール" => FolderRole::Spam,
        "archive" | "archives" | "アーカイブ" => FolderRole::Archive,
        _ => FolderRole::Other,
    }
}

fn summary_from_fetch(f: &Fetch, uid_validity: u32, mailbox: &str) -> Option<MessageSummary> {
    let uid = f.uid?;
    let flags = flags_of(f);
    let header = f.header().unwrap_or_default();
    let parsed = mail_parser::MessageParser::default().parse_headers(header);
    let (from, subject, date) = match &parsed {
        Some(m) => {
            let from = m.from().and_then(|a| a.first()).and_then(|a| {
                a.address().map(|e| Address {
                    name: a.name().map(str::to_string).filter(|n| !n.is_empty()),
                    email: e.to_string(),
                })
            });
            (
                from,
                m.subject().unwrap_or_default().to_string(),
                m.date().map(|d| d.to_rfc3339()),
            )
        }
        None => (None, String::new(), None),
    };
    let date = date
        .or_else(|| f.internal_date().map(|d| d.to_rfc3339()))
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
    Some(MessageSummary {
        id: message_id(uid_validity, uid, mailbox),
        thread_id: None,
        from: from.unwrap_or(Address {
            name: None,
            email: "unknown@invalid".into(),
        }),
        subject,
        snippet: String::new(),
        date,
        unread: !flags.0,
        flagged: flags.1,
    })
}

/// Returns (seen, flagged).
fn flags_of(f: &Fetch) -> (bool, bool) {
    let mut seen = false;
    let mut flagged = false;
    for fl in f.flags() {
        match fl {
            Flag::Seen => seen = true,
            Flag::Flagged => flagged = true,
            _ => {}
        }
    }
    (seen, flagged)
}

/// Quote a mailbox name for commands async-imap passes through verbatim
/// (UID MOVE / UID COPY). `select` and `append` quote on their own.
fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

const SUMMARY_QUERY: &str = "(UID FLAGS INTERNALDATE BODY.PEEK[HEADER])";

impl ImapProvider {
    pub fn new(settings: ImapSettings, password: String) -> Self {
        Self { settings, password }
    }

    async fn connect(&self) -> Result<Session> {
        let s = &self.settings.imap;
        let tcp = TcpStream::connect((s.host.as_str(), s.port))
            .await
            .map_err(net)?;
        let server_name =
            tokio_rustls::rustls::pki_types::ServerName::try_from(s.host.clone()).map_err(proto)?;
        let stream: Box<dyn Stream> = match s.security {
            Security::Tls => Box::new(
                tls::connector()
                    .connect(server_name, tcp)
                    .await
                    .map_err(net)?,
            ),
            Security::None => Box::new(tcp),
            Security::StartTls => {
                let mut client = async_imap::Client::new(tcp);
                read_greeting(&mut client).await?;
                client
                    .run_command_and_check_ok("STARTTLS", None)
                    .await
                    .map_err(imap_err)?;
                let tcp = client.into_inner();
                Box::new(
                    tls::connector()
                        .connect(server_name, tcp)
                        .await
                        .map_err(net)?,
                )
            }
        };
        let mut client = async_imap::Client::new(stream);
        if s.security != Security::StartTls {
            read_greeting(&mut client).await?;
        }
        client
            .login(&self.settings.username, &self.password)
            .await
            .map_err(|(e, _)| match e {
                async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_) => {
                    ProviderError::AuthRequired
                }
                other => imap_err(other),
            })
    }

    async fn with_session<T, F>(&self, f: F) -> Result<T>
    where
        F: for<'s> FnOnce(
            &'s mut Session,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T>> + Send + 's>,
        >,
    {
        let mut session = self.connect().await?;
        let result = f(&mut session).await;
        let _ = session.logout().await;
        result
    }

    async fn find_role(session: &mut Session, role: FolderRole) -> Result<Option<String>> {
        Ok(list_folders(session)
            .await?
            .into_iter()
            .find(|f| f.role == role)
            .map(|f| f.id))
    }

    async fn smtp_send(&self, from: &Address, message: &OutgoingMessage, raw: &[u8]) -> Result<()> {
        let s = &self.settings.smtp;
        let builder = match s.security {
            Security::Tls => AsyncSmtpTransport::<Tokio1Executor>::relay(&s.host).map_err(proto)?,
            Security::StartTls => {
                AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&s.host).map_err(proto)?
            }
            Security::None => AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&s.host),
        };
        let transport = builder
            .port(s.port)
            .credentials(Credentials::new(
                self.settings.username.clone(),
                self.password.clone(),
            ))
            .build();
        let parse = |a: &Address| a.email.parse::<lettre::Address>().map_err(proto);
        let recipients = message
            .to
            .iter()
            .chain(&message.cc)
            .chain(&message.bcc)
            .map(parse)
            .collect::<Result<Vec<_>>>()?;
        let envelope = Envelope::new(Some(parse(from)?), recipients).map_err(proto)?;
        transport.send_raw(&envelope, raw).await.map_err(|e| {
            if e.is_permanent() && e.to_string().to_lowercase().contains("auth") {
                ProviderError::AuthRequired
            } else {
                net(e)
            }
        })?;
        Ok(())
    }
}

async fn read_greeting<T: AsyncRead + AsyncWrite + Unpin + Send + Debug>(
    client: &mut async_imap::Client<T>,
) -> Result<()> {
    match client.read_response().await {
        Some(Ok(_)) => Ok(()),
        Some(Err(e)) => Err(net(e)),
        None => Err(ProviderError::Network(
            "connection closed before greeting".into(),
        )),
    }
}

async fn list_folders(session: &mut Session) -> Result<Vec<Folder>> {
    let names: Vec<_> = session
        .list(Some(""), Some("*"))
        .await
        .map_err(imap_err)?
        .try_collect()
        .await
        .map_err(imap_err)?;
    Ok(names
        .iter()
        .filter(|n| !n.attributes().contains(&NameAttribute::NoSelect))
        .map(|n| Folder {
            id: n.name().to_string(),
            name: if n.name().eq_ignore_ascii_case("INBOX") {
                "Inbox".to_string()
            } else {
                n.name().to_string()
            },
            role: role_of(n.name(), n.attributes()),
        })
        .collect())
}

async fn collect(
    stream: impl futures::Stream<Item = async_imap::error::Result<Fetch>>,
) -> Result<Vec<Fetch>> {
    stream.try_collect().await.map_err(imap_err)
}

#[async_trait]
impl MailProvider for ImapProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Imap
    }

    async fn list_folders(&self) -> Result<Vec<Folder>> {
        self.with_session(|s| Box::pin(list_folders(s))).await
    }

    async fn sync(&self, folder: &Folder, cursor: &SyncCursor) -> Result<SyncBatch> {
        let mailbox_name = folder.id.clone();
        let prev = Cursor::parse(cursor);
        self.with_session(move |s| {
            Box::pin(async move {
                let mb = s.select(&mailbox_name).await.map_err(imap_err)?;
                let uid_validity = mb.uid_validity.unwrap_or(0);
                let prev = prev.filter(|c| c.uid_validity == uid_validity);
                let mut batch = SyncBatch::default();

                if mb.exists == 0 {
                    batch.present = Some(vec![]);
                    batch.next = Cursor {
                        uid_validity,
                        min_uid: 0,
                        max_uid: 0,
                    }
                    .to_sync();
                    return Ok(batch);
                }

                let new_fetches = match prev {
                    Some(c) => {
                        let f = s
                            .uid_fetch(format!("{}:*", c.max_uid + 1), SUMMARY_QUERY)
                            .await
                            .map_err(imap_err)?;
                        // `N:*` always returns the last message even if its UID < N.
                        collect(f)
                            .await?
                            .into_iter()
                            .filter(|f| f.uid.is_some_and(|u| u > c.max_uid))
                            .collect::<Vec<_>>()
                    }
                    None => {
                        let start = mb.exists.saturating_sub(INITIAL_WINDOW - 1).max(1);
                        let f = s
                            .fetch(format!("{start}:*"), SUMMARY_QUERY)
                            .await
                            .map_err(imap_err)?;
                        collect(f).await?
                    }
                };

                let mut present: Vec<String> = vec![];
                let mut min_uid = prev.map(|c| c.min_uid).unwrap_or(u32::MAX);
                let mut max_uid = prev.map(|c| c.max_uid).unwrap_or(0);
                for f in &new_fetches {
                    if let Some(sum) = summary_from_fetch(f, uid_validity, &mailbox_name) {
                        let uid = f.uid.unwrap_or(0);
                        min_uid = min_uid.min(uid);
                        max_uid = max_uid.max(uid);
                        present.push(sum.id.clone());
                        batch.upserted.push(sum);
                    }
                }

                // Refresh flags and detect deletions for the window we already track.
                if let Some(c) = prev {
                    if c.max_uid > 0 {
                        let f = s
                            .uid_fetch(format!("{}:{}", c.min_uid.max(1), c.max_uid), "(UID FLAGS)")
                            .await
                            .map_err(imap_err)?;
                        for f in collect(f).await? {
                            let Some(uid) = f.uid else { continue };
                            if uid > c.max_uid {
                                continue;
                            }
                            let (seen, flagged) = flags_of(&f);
                            let id = message_id(uid_validity, uid, &mailbox_name);
                            batch.flag_updates.push((
                                id.clone(),
                                FlagUpdate {
                                    unread: !seen,
                                    flagged,
                                },
                            ));
                            present.push(id);
                        }
                    }
                }

                if min_uid == u32::MAX {
                    min_uid = 0;
                }
                batch.present = Some(present);
                batch.next = Cursor {
                    uid_validity,
                    min_uid,
                    max_uid,
                }
                .to_sync();
                Ok(batch)
            })
        })
        .await
    }

    async fn fetch_raw(&self, message_id: &str) -> Result<Vec<u8>> {
        let id = message_id.to_string();
        self.with_session(move |s| {
            Box::pin(async move {
                let r = parse_message_id(&id)?;
                let mb = s.select(r.mailbox).await.map_err(imap_err)?;
                if mb.uid_validity.unwrap_or(0) != r.uid_validity {
                    return Err(ProviderError::NotFound);
                }
                let f = s
                    .uid_fetch(r.uid.to_string(), "(UID BODY.PEEK[])")
                    .await
                    .map_err(imap_err)?;
                collect(f)
                    .await?
                    .into_iter()
                    .find(|f| f.uid == Some(r.uid))
                    .and_then(|f| f.body().map(<[u8]>::to_vec))
                    .ok_or(ProviderError::NotFound)
            })
        })
        .await
    }

    async fn send(&self, from: &Address, message: &OutgoingMessage) -> Result<()> {
        let raw = crate::mime::build(from, message, false)?;
        self.smtp_send(from, message, &raw).await?;
        // Most IMAP servers don't save sent mail automatically.
        self.with_session(move |s| {
            Box::pin(async move {
                if let Some(sent) = Self::find_role(s, FolderRole::Sent).await? {
                    s.append(&sent, Some("(\\Seen)"), None, &raw)
                        .await
                        .map_err(imap_err)?;
                }
                Ok(())
            })
        })
        .await
        .or_else(|e| {
            log::warn!("message sent but saving to Sent failed: {e}");
            Ok(())
        })
    }

    async fn move_message(&self, message_id: &str, _from: &Folder, to: &Folder) -> Result<()> {
        let id = message_id.to_string();
        let dest = to.id.clone();
        self.with_session(move |s| {
            Box::pin(async move {
                let r = parse_message_id(&id)?;
                s.select(r.mailbox).await.map_err(imap_err)?;
                let uid = r.uid.to_string();
                if s.uid_mv(&uid, quote(&dest)).await.is_ok() {
                    return Ok(());
                }
                // No MOVE extension: COPY + \Deleted + EXPUNGE.
                s.uid_copy(&uid, quote(&dest)).await.map_err(imap_err)?;
                let st = s
                    .uid_store(&uid, "+FLAGS.SILENT (\\Deleted)")
                    .await
                    .map_err(imap_err)?;
                collect(st).await?;
                let ex = s.uid_expunge(&uid).await.map_err(imap_err)?;
                let _: Vec<_> = ex.try_collect().await.map_err(imap_err)?;
                Ok(())
            })
        })
        .await
    }

    async fn archive(&self, message_id: &str, from: &Folder) -> Result<()> {
        let folders = self.list_folders().await?;
        let archive = folders
            .into_iter()
            .find(|f| f.role == FolderRole::Archive)
            .ok_or_else(|| ProviderError::Protocol("this account has no archive folder".into()))?;
        self.move_message(message_id, from, &archive).await
    }

    async fn set_flags(
        &self,
        message_id: &str,
        unread: Option<bool>,
        flagged: Option<bool>,
    ) -> Result<()> {
        let id = message_id.to_string();
        self.with_session(move |s| {
            Box::pin(async move {
                let r = parse_message_id(&id)?;
                s.select(r.mailbox).await.map_err(imap_err)?;
                let uid = r.uid.to_string();
                let mut ops = vec![];
                if let Some(u) = unread {
                    ops.push(if u {
                        "-FLAGS.SILENT (\\Seen)"
                    } else {
                        "+FLAGS.SILENT (\\Seen)"
                    });
                }
                if let Some(f) = flagged {
                    ops.push(if f {
                        "+FLAGS.SILENT (\\Flagged)"
                    } else {
                        "-FLAGS.SILENT (\\Flagged)"
                    });
                }
                for op in ops {
                    let st = s.uid_store(&uid, op).await.map_err(imap_err)?;
                    collect(st).await?;
                }
                Ok(())
            })
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_ids_round_trip_with_colons_in_mailbox() {
        let id = message_id(7, 42, "Work:2026/Q4");
        let r = parse_message_id(&id).unwrap();
        assert_eq!((r.uid_validity, r.uid, r.mailbox), (7, 42, "Work:2026/Q4"));
        assert!(parse_message_id("garbage").is_err());
    }

    #[test]
    fn cursor_round_trip() {
        let c = Cursor {
            uid_validity: 1,
            min_uid: 5,
            max_uid: 99,
        };
        assert_eq!(Cursor::parse(&c.to_sync()), Some(c));
        assert_eq!(Cursor::parse(&SyncCursor(None)), None);
        assert_eq!(Cursor::parse(&SyncCursor(Some("x".into()))), None);
    }

    #[test]
    fn roles_from_special_use_and_names() {
        assert_eq!(role_of("INBOX", &[]), FolderRole::Inbox);
        assert_eq!(
            role_of("Whatever", &[NameAttribute::Sent]),
            FolderRole::Sent
        );
        assert_eq!(role_of("INBOX.Trash", &[]), FolderRole::Trash);
        assert_eq!(role_of("[Gmail]/Spam", &[]), FolderRole::Spam);
        assert_eq!(role_of("Projects", &[]), FolderRole::Other);
    }

    #[test]
    fn quotes_mailbox_names() {
        assert_eq!(quote(r#"a "b"\c"#), r#""a \"b\"\\c""#);
    }
}
