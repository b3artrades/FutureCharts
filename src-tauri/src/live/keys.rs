//! Data source credentials (Alpaca, Massive, Databento, Rithmic, Ironbeam): kept in the app's data folder
//! (`data-keys.json`, readable only by the user on Unix), never sent to the window in full.
//! Venues read them when they connect, so a changed key takes effect on the next connection.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

/// Provider → field → value ("alpaca" → "key_id" → "PK…").
pub type KeyMap = BTreeMap<String, BTreeMap<String, String>>;

/// The fields each provider takes, and which of them are secret.
pub const FIELDS: &[(&str, &[(&str, bool)])] = &[
    ("alpaca", &[("key_id", true), ("secret", true), ("feed", false)]),
    ("massive", &[("key", true), ("timing", false)]),
    ("databento", &[("key", true), ("depth", false)]),
    ("rithmic", &[("user", false), ("password", true), ("system", false), ("gateway", false), ("app", false), ("depth", false)]),
    ("ironbeam", &[("user", false), ("apikey", true), ("password", true), ("env", false), ("depth", false)]),
];

fn known(provider: &str, field: &str) -> Option<bool> {
    FIELDS.iter().find(|(p, _)| *p == provider)?.1.iter().find(|(f, _)| *f == field).map(|(_, secret)| *secret)
}

#[derive(Clone, Default)]
pub struct DataKeys {
    inner: Arc<RwLock<KeyMap>>,
    file: Arc<RwLock<Option<PathBuf>>>,
}

impl DataKeys {
    /// Reads the saved keys (call once the app's data folder is known).
    pub fn load(&self, file: PathBuf) {
        let map: KeyMap = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        *self.inner.write().unwrap() = map;
        *self.file.write().unwrap() = Some(file);
    }

    /// One field ("" when unset).
    pub fn get(&self, provider: &str, field: &str) -> String {
        self.inner.read().unwrap().get(provider).and_then(|m| m.get(field)).cloned().unwrap_or_default()
    }

    /// Sets a provider's fields (empty values remove them) and saves. Unknown fields are refused.
    pub fn set(&self, provider: &str, values: &HashMap<String, String>) -> Result<(), String> {
        for f in values.keys() {
            if known(provider, f).is_none() {
                return Err(format!("Unknown setting {provider}.{f}"));
            }
        }
        let snapshot = {
            let mut m = self.inner.write().unwrap();
            let e = m.entry(provider.to_string()).or_default();
            for (k, v) in values {
                let v = v.trim();
                if v.is_empty() {
                    e.remove(k);
                } else {
                    e.insert(k.clone(), v.to_string());
                }
            }
            if e.is_empty() {
                m.remove(provider);
            }
            m.clone()
        };
        if let Some(file) = self.file.read().unwrap().clone() {
            write_file(&file, &snapshot)?;
        }
        Ok(())
    }

    /// What the window may see: secrets masked, other settings as they are.
    pub fn masked(&self) -> KeyMap {
        let m = self.inner.read().unwrap();
        let mut out = KeyMap::new();
        for (p, fields) in m.iter() {
            let e = out.entry(p.clone()).or_default();
            for (f, v) in fields {
                let secret = known(p, f).unwrap_or(true);
                e.insert(f.clone(), if secret { crate::ai::mask(v) } else { v.clone() });
            }
        }
        out
    }

    /// For tests: keys without a file.
    pub fn with(entries: &[(&str, &str, &str)]) -> Self {
        let k = DataKeys::default();
        {
            let mut m = k.inner.write().unwrap();
            for (p, f, v) in entries {
                m.entry(p.to_string()).or_default().insert(f.to_string(), v.to_string());
            }
        }
        k
    }
}

fn write_file(file: &Path, keys: &KeyMap) -> Result<(), String> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(file, serde_json::to_string_pretty(keys).unwrap()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_masks_and_saves() {
        let dir = std::env::temp_dir().join(format!("b3ar-keys-{}", std::process::id()));
        let file = dir.join("data-keys.json");
        let k = DataKeys::default();
        k.load(file.clone());
        let mut v = HashMap::new();
        v.insert("key_id".to_string(), " PKABCDEFGHIJKLMNOP ".to_string());
        v.insert("secret".to_string(), "secretsecretsecretsecret".to_string());
        v.insert("feed".to_string(), "iex".to_string());
        k.set("alpaca", &v).unwrap();
        assert_eq!(k.get("alpaca", "key_id"), "PKABCDEFGHIJKLMNOP");
        let m = k.masked();
        assert_eq!(m["alpaca"]["feed"], "iex");
        assert!(!m["alpaca"]["secret"].contains("secretsecret"));
        // Saved and read back.
        let k2 = DataKeys::default();
        k2.load(file.clone());
        assert_eq!(k2.get("alpaca", "secret"), "secretsecretsecretsecret");
        // Empty removes; unknown fields are refused.
        let mut clear = HashMap::new();
        clear.insert("secret".to_string(), String::new());
        k.set("alpaca", &clear).unwrap();
        assert_eq!(k.get("alpaca", "secret"), "");
        let mut bad = HashMap::new();
        bad.insert("password".to_string(), "x".to_string());
        assert!(k.set("alpaca", &bad).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
