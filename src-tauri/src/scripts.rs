//! Chartscript files: one `<id>.ts` per script in the app data folder's `scripts` directory, so
//! they can also be edited in another editor. Each save keeps the previous text in
//! `scripts/.history/<id>/<unix ms>.ts` (the newest 50 per script).

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const KEEP_VERSIONS: usize = 50;

#[derive(Serialize, Debug, PartialEq)]
pub struct ScriptFile {
    pub id: String,
    /// Last modified, unix ms.
    pub modified: u64,
}

/// Script ids are file names: lowercase letters, digits, `-` and `_` only (no paths).
pub fn valid_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_') && !id.starts_with('-');
    if ok { Ok(()) } else { Err(format!("Invalid script name \"{id}\"")) }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn modified_ms(p: &Path) -> u64 {
    fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn list(dir: &Path) -> Result<Vec<ScriptFile>, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for e in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("ts") {
            continue;
        }
        let Some(id) = p.file_stem().and_then(|x| x.to_str()) else { continue };
        if valid_id(id).is_ok() {
            out.push(ScriptFile { id: id.to_string(), modified: modified_ms(&p) });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

pub fn read(dir: &Path, id: &str) -> Result<String, String> {
    valid_id(id)?;
    fs::read_to_string(dir.join(format!("{id}.ts"))).map_err(|e| format!("Can't read {id}: {e}"))
}

/// Writes the script, first keeping the text it replaces in the history. Returns the new modified time.
pub fn write(dir: &Path, id: &str, code: &str) -> Result<u64, String> {
    valid_id(id)?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{id}.ts"));
    if let Ok(old) = fs::read_to_string(&path) {
        if old == code {
            return Ok(modified_ms(&path));
        }
        keep(dir, id, &old)?;
    }
    // Write beside it, then rename: a crash mid-save never leaves half a script.
    let tmp = dir.join(format!(".{id}.ts.tmp"));
    fs::write(&tmp, code).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(modified_ms(&path))
}

/// Puts `text` in the script's history under the current time (unique even for saves in the same ms).
fn keep(dir: &Path, id: &str, text: &str) -> Result<(), String> {
    let hist = dir.join(".history").join(id);
    fs::create_dir_all(&hist).map_err(|e| e.to_string())?;
    let mut ts = now_ms();
    while hist.join(format!("{ts}.ts")).exists() {
        ts += 1;
    }
    fs::write(hist.join(format!("{ts}.ts")), text).map_err(|e| e.to_string())?;
    prune(&hist);
    Ok(())
}

fn versions(hist: &Path) -> Vec<u64> {
    let mut v: Vec<u64> = fs::read_dir(hist)
        .map(|rd| rd.flatten().filter_map(|e| e.path().file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse().ok())).collect())
        .unwrap_or_default();
    v.sort_unstable_by(|a, b| b.cmp(a));
    v
}

fn prune(hist: &Path) {
    for ts in versions(hist).into_iter().skip(KEEP_VERSIONS) {
        let _ = fs::remove_file(hist.join(format!("{ts}.ts")));
    }
}

/// Saved versions, newest first (unix ms).
pub fn history(dir: &Path, id: &str) -> Result<Vec<u64>, String> {
    valid_id(id)?;
    Ok(versions(&dir.join(".history").join(id)))
}

pub fn read_version(dir: &Path, id: &str, ts: u64) -> Result<String, String> {
    valid_id(id)?;
    fs::read_to_string(dir.join(".history").join(id).join(format!("{ts}.ts"))).map_err(|e| e.to_string())
}

/// Deletes the script, keeping its text in the history (so it can be brought back by hand).
pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    valid_id(id)?;
    let path = dir.join(format!("{id}.ts"));
    if let Ok(old) = fs::read_to_string(&path) {
        keep(dir, id, &old)?;
    }
    fs::remove_file(&path).map_err(|e| e.to_string())
}

pub fn rename(dir: &Path, from: &str, to: &str) -> Result<(), String> {
    valid_id(from)?;
    valid_id(to)?;
    let dst = dir.join(format!("{to}.ts"));
    if dst.exists() {
        return Err(format!("A script named \"{to}\" already exists"));
    }
    fs::rename(dir.join(format!("{from}.ts")), dst).map_err(|e| e.to_string())?;
    let h = dir.join(".history");
    if h.join(from).exists() {
        let _ = fs::rename(h.join(from), h.join(to));
    }
    Ok(())
}

pub fn scripts_dir(app_data: PathBuf) -> PathBuf {
    app_data.join("scripts")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("b3ar-scripts-{name}-{}", now_ms()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn ids_cannot_escape_the_folder() {
        assert!(valid_id("ema-cross_2").is_ok());
        for bad in ["", "../x", "a/b", "A", "x.ts", "-x", "a b"] {
            assert!(valid_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn saves_keep_the_previous_text() {
        let d = tmp("hist");
        write(&d, "ema", "one").unwrap();
        write(&d, "ema", "one").unwrap(); // unchanged: no new version
        write(&d, "ema", "two").unwrap();
        write(&d, "ema", "three").unwrap();
        assert_eq!(read(&d, "ema").unwrap(), "three");
        let h = history(&d, "ema").unwrap();
        assert_eq!(h.len(), 2);
        assert_eq!(read_version(&d, "ema", h[0]).unwrap(), "two");
        assert_eq!(read_version(&d, "ema", h[1]).unwrap(), "one");
        assert_eq!(list(&d).unwrap().iter().map(|f| f.id.as_str()).collect::<Vec<_>>(), vec!["ema"]);
        rename(&d, "ema", "ema2").unwrap();
        assert_eq!(history(&d, "ema2").unwrap().len(), 2);
        remove(&d, "ema2").unwrap();
        assert!(list(&d).unwrap().is_empty());
        assert_eq!(history(&d, "ema2").unwrap().len(), 3);
        let _ = fs::remove_dir_all(&d);
    }
}
