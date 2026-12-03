use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use shrike_core::PROTOCOL_VERSION;

/// Commands implemented by the engine.
///
/// Analyses whose inputs are JavaScript-ecosystem formats (coverage,
/// type-aware, similar, mutation) stay host-side: the engine receives only
/// normalized symbol evidence through the cleanup request. `guard` is an
/// engine command because it compares two snapshots.
pub const COMMANDS: &[&str] = &[
    "ping",
    "version",
    "analyze",
    "scan",
    "delta",
    "plan",
    "proof",
    "join-build",
    "augment-build",
    "cleanup",
    "dupes",
    "health",
    "arch",
    "flags",
    "style",
    "security",
    "guard",
    "sources",
    "manifests",
    "edits",
    "shutdown",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub protocol_version: String,
    pub id: String,
    pub command: String,
    pub payload: Box<RawValue>,
}

impl PartialEq for Request {
    fn eq(&self, other: &Self) -> bool {
        self.protocol_version == other.protocol_version
            && self.id == other.id
            && self.command == other.command
            && self.payload.get() == other.payload.get()
    }
}

impl Request {
    /// Construct a request from a JSON payload value.
    ///
    /// # Panics
    /// Panics only if `serde_json::Value` fails to serialize (impossible for valid values).
    #[must_use]
    pub fn new(id: impl Into<String>, command: impl Into<String>, payload: Value) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION.to_string(),
            id: id.into(),
            command: command.into(),
            payload: serde_json::value::to_raw_value(&payload).expect("JSON Value is serializable"),
        }
    }

    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.protocol_version != PROTOCOL_VERSION {
            return Err(ProtocolError::new(
                "unsupported_protocol",
                format!(
                    "protocolVersion {} is not supported; expected {}",
                    self.protocol_version, PROTOCOL_VERSION
                ),
            ));
        }
        if self.id.trim().is_empty() {
            return Err(ProtocolError::new("missing_id", "request id is required"));
        }
        if self.command.trim().is_empty() {
            return Err(ProtocolError::new(
                "missing_command",
                "request command is required",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Response {
    pub protocol_version: String,
    pub id: Option<String>,
    pub ok: bool,
    pub result: Option<Value>,
    pub error: Option<ProtocolError>,
}

impl Response {
    #[must_use]
    pub fn success(id: impl Into<String>, result: Value) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION.to_string(),
            id: Some(id.into()),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    #[must_use]
    pub fn failure(id: Option<String>, error: ProtocolError) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION.to_string(),
            id,
            ok: false,
            result: None,
            error: Some(error),
        }
    }

    /// A partial result, a missing result, or a missing error is invalid.
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.protocol_version != PROTOCOL_VERSION {
            return Err(ProtocolError::new(
                "unsupported_protocol",
                "response protocol version does not match",
            ));
        }
        match (self.ok, self.result.as_ref(), self.error.as_ref()) {
            (true, Some(_), None) => Ok(()),
            (false, None, Some(_)) => Ok(()),
            (true, None, _) => Err(ProtocolError::new(
                "partial_result",
                "ok response is missing result",
            )),
            (true, _, Some(_)) => Err(ProtocolError::new(
                "partial_result",
                "ok response must not carry an error",
            )),
            (false, Some(_), _) => Err(ProtocolError::new(
                "partial_result",
                "error response must not carry a result",
            )),
            (false, _, None) => Err(ProtocolError::new(
                "partial_result",
                "error response is missing error",
            )),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtocolError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

impl ProtocolError {
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }
}
