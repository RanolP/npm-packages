//! The identity an app carries on its outbound requests. The deployer gives each app headers per origin, and days
//! adds them to the app's requests to exactly that origin, over whatever the app set. The app never sees them.

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

/// Headers to send with every request to `origin` (`scheme://host[:port]`), as a deploy gives them.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Outbound {
    pub origin: String,
    pub headers: BTreeMap<String, String>,
}

/// Headers that frame or route the request, which days does not let a deploy set.
const RESERVED: &[&str] = &["host", "content-length", "transfer-encoding", "connection"];

/// The origin of `url` as `scheme://host[:port]`, or `None` for a URL without one.
pub fn origin_of(url: &reqwest::Url) -> Option<String> {
    let origin = url.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

fn compile(outbound: &[Outbound]) -> Result<Vec<(String, HeaderMap)>, String> {
    let mut rules: Vec<(String, HeaderMap)> = Vec::new();
    for Outbound { origin, headers } in outbound {
        let parsed = reqwest::Url::parse(origin).ok().and_then(|url| origin_of(&url));
        if parsed.as_deref() != Some(origin.trim_end_matches('/')) {
            return Err(format!("{origin:?} is not an origin such as \"https://example.com:8443\""));
        }
        let origin = parsed.unwrap_or_default();
        if rules.iter().any(|(known, _)| *known == origin) {
            return Err(format!("{origin} is given twice"));
        }
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            let header = HeaderName::from_bytes(name.as_bytes()).map_err(|_| format!("{name:?} is not a header name"))?;
            if RESERVED.contains(&header.as_str()) {
                return Err(format!("days does not send {name} as an outbound header"));
            }
            map.insert(header, HeaderValue::from_str(value).map_err(|_| format!("The value of {name} is not a header value"))?);
        }
        rules.push((origin, map));
    }
    Ok(rules)
}

struct Rules {
    outbound: Vec<Outbound>,
    compiled: Vec<(String, HeaderMap)>,
}

/// An app version's outbound headers. Clones share them, so a change reaches the version's running isolate.
#[derive(Clone)]
pub struct Identity(Arc<RwLock<Rules>>);

impl Identity {
    pub fn new(outbound: &[Outbound]) -> Result<Self, String> {
        Ok(Identity(Arc::new(RwLock::new(Rules { outbound: outbound.to_vec(), compiled: compile(outbound)? }))))
    }

    /// Replaces the headers; the requests the app sends after this carry the new ones.
    pub fn set(&self, outbound: &[Outbound]) -> Result<(), String> {
        let compiled = compile(outbound)?;
        *self.0.write().expect("outbound rules") = Rules { outbound: outbound.to_vec(), compiled };
        Ok(())
    }

    pub fn outbound(&self) -> Vec<Outbound> {
        self.0.read().expect("outbound rules").outbound.clone()
    }

    /// The headers to add to a request to `url`, if its origin has any.
    pub fn headers_for(&self, url: &reqwest::Url) -> Option<HeaderMap> {
        let origin = origin_of(url)?;
        let rules = self.0.read().expect("outbound rules");
        rules.compiled.iter().find(|(known, _)| *known == origin).map(|(_, headers)| headers.clone())
    }
}
