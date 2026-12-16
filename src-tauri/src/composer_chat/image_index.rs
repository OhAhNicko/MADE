//! Incremental gallery pages. The frontend stores only public metadata and
//! this checkpoint. The caller verifies the exact session before each page.
use super::{mark_images, parse_public, RECORD_LIMIT};
use serde_json::{json, Value};
use std::fs::{File, Metadata};
use std::hash::{Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::UNIX_EPOCH;

const PAGE_BYTES: u64 = 16 * 1024 * 1024;
const PAGE_ITEMS: usize = 160;

fn stamp(meta: &Metadata) -> u128 {
    meta.modified().ok().and_then(|dt| dt.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_nanos())
}

// Keep the last complete newline, not EOF. A partially written JSON record
// is retried on the next append. Check the original file and sample both
// ends of the indexed range so truncation and replacement invalidate it.
fn signature(file: &mut File, meta: &Metadata, path: &Path, offset: u64) -> io::Result<u64> {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut hash);
    meta.created().ok().hash(&mut hash);
    let mut buf = [0; 4096];
    let len = offset.min(buf.len() as u64) as usize;
    for start in [0, offset - len as u64] {
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut buf[..len])?;
        hash.write(&buf[..len]);
    }
    Ok(hash.finish())
}

fn resume(cursor: &str, file: &mut File, meta: &Metadata, path: &Path) -> Option<u64> {
    let mut parts = cursor.strip_prefix("g1:")?.split(':');
    let offset = parts.next()?.parse::<u64>().ok()?;
    let size = parts.next()?.parse::<u64>().ok()?;
    let modified = parts.next()?.parse::<u128>().ok()?;
    let previous = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() || offset > size || size > meta.len() ||
        (size == meta.len() && modified != stamp(meta)) ||
        signature(file, meta, path, offset).ok()? != previous {
        return None;
    }
    Some(offset)
}

pub(super) fn checkpoint(file: &mut File, meta: &Metadata, path: &Path, offset: u64) -> io::Result<String> {
    let fingerprint = signature(file, meta, path, offset)?;
    Ok(format!("g1:{offset}:{}:{}:{fingerprint}", meta.len(), stamp(meta)))
}

pub(super) fn media_row(row: &Value) -> Option<Value> {
    if !row["images"].is_array() { return None; }
    let mut entry = json!({"role": row["role"], "text": "", "images":row["images"]});
    for field in ["id", "codexView"] {
        if let Some(value) = row.get(field) { entry[field] = value.clone(); }
    }
    Some(entry)
}

pub(super) fn page(cli: &str, path: &Path, cursor: &str) -> io::Result<Value> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let size = meta.len();
    let saved = resume(cursor, &mut file, &meta, path);
    let start = saved.unwrap_or_default();
    file.seek(SeekFrom::Start(start))?;
    let mut offset = start;
    let mut rows = Vec::new();
    let mut line = Vec::new();
    let mut chunk = Vec::new();
    let mut reader = BufReader::with_capacity(256 * 1024, (&mut file).take(size - start));
    // The full public parser is authoritative. Skip text-only records before
    // JSON deserialization. Escaped keys are always sent through the parser.
    static MEDIA: std::sync::OnceLock<regex::bytes::Regex> = std::sync::OnceLock::new();
    let media = MEDIA.get_or_init(|| regex::bytes::Regex::new(r"(?i-u)image|inlineData|read|\\u").unwrap());
    while offset < size && offset - start < PAGE_BYTES && rows.len() < PAGE_ITEMS {
        line.clear();
        let n = reader.by_ref().take(RECORD_LIMIT).read_until(b'\n', &mut line)?;
        if n == 0 { break; }
        if line.last() != Some(&b'\n') {
            if n as u64 == RECORD_LIMIT {
                let skipped = reader.skip_until(b'\n')?;
                if skipped > 0 { offset += n as u64 + skipped as u64; continue; }
            }
            break;
        }
        if media.is_match(&line) {
            chunk.clear();
            // The buffered reader already found this newline. Avoid a second
            // byte-by-byte line scan of potentially multi-MB Base64 fields.
            if let Some(record) = std::str::from_utf8(&line).ok()
                .and_then(|text| serde_json::from_str::<Value>(text).ok()) {
                parse_public(cli, &record, &mut chunk);
                mark_images(&mut chunk, offset, n);
            }
            rows.extend(chunk.iter().filter_map(media_row));
        }
        offset += n as u64;
    }
    drop(reader);
    let cursor = checkpoint(&mut file, &meta, path, offset)?;
    Ok(json!({
        "rows":rows, "cursor":cursor, "reset":saved.is_none(),
        "complete":offset == size || (offset - start < PAGE_BYTES && rows.len() < PAGE_ITEMS),
        "scanned":offset-start, "offset":offset, "size":size
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn large_index_paginates_resumes_and_invalidates() {
        let path = std::env::temp_dir().join(format!("made-index-{}.jsonl", uuid::Uuid::new_v4()));
        let mut file = std::io::BufWriter::new(File::create(&path).unwrap());
        let payload = "QUJD".repeat(8192);
        for i in 0..640 {
            writeln!(file, "{}", json!({"type":"response_item","payload":{"type":"custom_tool_call_output",
                "call_id":format!("call-{i}"), "output":[{"type":"input_image","image_url":format!("data:image/png;base64,{payload}")}]}})).unwrap();
        }
        let mut file = file.into_inner().unwrap();
        let size = file.metadata().unwrap().len();
        let chat = super::super::read_chat("codex", &path, "").unwrap();
        assert_eq!(chat["gallery"]["rows"].as_array().unwrap().len(), 640);
        assert!(chat["gallery"]["cursor"].is_string());
        assert!(!chat["gallery"].to_string().contains("base64"));
        let mut cursor = String::new();
        let mut count = 0;
        let mut bytes = 0;
        let mut pages = 0;
        let timer = std::time::Instant::now();
        loop {
            let group = page("codex", &path, &cursor).unwrap();
            assert_eq!(group["reset"], cursor.is_empty());
            assert!(!group.to_string().contains("base64"));
            let items = group["rows"].as_array().unwrap();
            assert!(items.len() <= PAGE_ITEMS);
            count += items.len();
            bytes += group["scanned"].as_u64().unwrap();
            cursor = group["cursor"].as_str().unwrap().to_owned();
            pages += 1;
            if group["complete"] == true { break; }
        }
        assert_eq!(count, 640);
        assert!(pages > 1);
        assert_eq!(bytes, size);
        let cold = timer.elapsed();
        let timer = std::time::Instant::now();
        let warm = page("codex", &path, &cursor).unwrap();
        assert_eq!(warm["scanned"], 0);
        assert_eq!(warm["rows"], json!([]));
        eprintln!("MADE_INDEX_BENCH images={count} bytes={bytes} pages={pages} cold={cold:?} warm={:?}", timer.elapsed());

        let extra = json!({"type":"event_msg","payload":{"type":"view_image_tool_call",
            "call_id":"extra","path":"/tmp/extra.webp"}}).to_string();
        write!(file, "{extra}").unwrap();
        let incomplete = page("codex", &path, &cursor).unwrap();
        assert_eq!(incomplete["scanned"], 0);
        assert_eq!(incomplete["complete"], true);
        writeln!(file).unwrap();
        let updated = page("codex", &path, incomplete["cursor"].as_str().unwrap()).unwrap();
        assert_eq!(updated["rows"][0]["id"], "extra");
        assert_eq!(updated["scanned"], extra.len() + 1);
        file.seek(SeekFrom::Start(0)).unwrap();
        file.write_all(b" ").unwrap();
        assert_eq!(page("codex", &path, &cursor).unwrap()["reset"], true);
        drop(file);
        std::fs::write(&path, format!("{extra}\n")).unwrap();
        assert_eq!(page("codex", &path, &cursor).unwrap()["reset"], true);
        std::fs::remove_file(path).unwrap();
    }
}
