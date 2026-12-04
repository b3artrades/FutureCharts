//! Raw message recorder: every message a feed receives, as received, one JSON
//! line each: {"t":<receive time, unix ns>,"v":"<venue>","m":<message>}.
//! Recordings let a bug seen live be replayed exactly, and build test fixtures.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub struct Recorder {
    inner: Mutex<Option<(PathBuf, BufWriter<File>, u64)>>,
}

impl Recorder {
    /// Starts writing to a new file in `dir`. Returns its path.
    pub fn start(&self, dir: &Path) -> Result<PathBuf, String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("Can't create {}: {e}", dir.display()))?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let path = dir.join(format!("live-{now}.jsonl"));
        let f = File::create(&path).map_err(|e| format!("Can't create {}: {e}", path.display()))?;
        *self.inner.lock().unwrap() = Some((path.clone(), BufWriter::new(f), 0));
        Ok(path)
    }

    /// Stops recording. Returns the file and how many messages it holds.
    pub fn stop(&self) -> Option<(PathBuf, u64)> {
        let (path, mut w, n) = self.inner.lock().unwrap().take()?;
        let _ = w.flush();
        Some((path, n))
    }

    pub fn active(&self) -> Option<(PathBuf, u64)> {
        self.inner.lock().unwrap().as_ref().map(|(p, _, n)| (p.clone(), *n))
    }

    pub fn write(&self, venue: &str, msg: &str) {
        let mut g = self.inner.lock().unwrap();
        let Some((_, w, n)) = g.as_mut() else { return };
        let t = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        // Messages are JSON already; anything else is stored as a string.
        let body = msg.trim();
        let ok = if body.starts_with('{') || body.starts_with('[') {
            writeln!(w, "{{\"t\":{t},\"v\":\"{venue}\",\"m\":{body}}}")
        } else {
            writeln!(w, "{{\"t\":{t},\"v\":\"{venue}\",\"m\":{}}}", serde_json::Value::String(body.to_string()))
        };
        if ok.is_ok() {
            *n += 1;
            if *n % 500 == 0 {
                let _ = w.flush();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_lines() {
        let dir = std::env::temp_dir().join(format!("b3ar-rec-test-{}", std::process::id()));
        let r = Recorder::default();
        r.write("x", "{\"ignored\":1}"); // not recording yet
        let p = r.start(&dir).unwrap();
        r.write("coinbase", "{\"a\":1}");
        r.write("coinbase", "pong");
        let (p2, n) = r.stop().unwrap();
        assert_eq!((p2, n), (p.clone(), 2));
        let text = std::fs::read_to_string(&p).unwrap();
        let lines: Vec<serde_json::Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["m"]["a"], 1);
        assert_eq!(lines[1]["m"], "pong");
        assert_eq!(lines[0]["v"], "coinbase");
        let _ = std::fs::remove_dir_all(dir);
    }
}
