use serde::Serialize;

use crate::providers::ProviderError;

/// Error type returned from Tauri commands. Serialized as `{ kind, message }`
/// so the UI can branch on `kind` (e.g. prompt re-auth on `auth_required`).
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error(transparent)]
    Provider(#[from] ProviderError),
    #[error("storage error: {0}")]
    Storage(#[from] rusqlite::Error),
    #[error("credential store error: {0}")]
    Secret(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid input: {0}")]
    Invalid(String),
    #[error("OAuth is not configured for {0}; set the client id at build time")]
    OAuthNotConfigured(&'static str),
    #[error("not signed in to multimail")]
    NotSignedIn,
    #[error("multimail server: {0}")]
    Cloud(String),
    #[error("daily AI limit reached")]
    QuotaExceeded,
    #[error("the AI declined this request")]
    AiRefused,
    #[error("upgrading is not available on this server")]
    BillingUnavailable,
    #[error("{0}")]
    Other(String),
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            AppError::Provider(ProviderError::AuthRequired) => "auth_required",
            AppError::Provider(ProviderError::Network(_)) => "network",
            AppError::Provider(_) => "provider",
            AppError::Storage(_) => "storage",
            AppError::Secret(_) => "secret",
            AppError::NotFound(_) => "not_found",
            AppError::Invalid(_) => "invalid",
            AppError::OAuthNotConfigured(_) => "oauth_not_configured",
            AppError::NotSignedIn => "not_signed_in",
            AppError::Cloud(_) => "cloud",
            AppError::QuotaExceeded => "quota_exceeded",
            AppError::AiRefused => "ai_refused",
            AppError::BillingUnavailable => "billing_unavailable",
            AppError::Other(_) => "other",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("AppError", 2)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}

pub type AppResult<T> = std::result::Result<T, AppError>;
