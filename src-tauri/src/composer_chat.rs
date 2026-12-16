//! Read only the active CLI's public conversation. Neither raw JSONL nor
//! internal notes, reasoning blocks or hidden instruction messages cross IPC.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

mod activity;
mod image_index;
mod history;
pub(crate) use history::{claude_project_dir, session_root};

// Image-bearing JSONL records can exceed the old 4 MiB transcript tail.
const TAIL: u64 = 24 * 1024 * 1024;
const RECORD_LIMIT: u64 = 32 * 1024 * 1024;
const KEEP: usize = 400;

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

fn limited(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

// Whitelist text parts. In particular do not serialize unknown blocks,
// images, tool arguments, or thought summaries as message text.
fn content(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return limited(s, 65536);
    }
    let Some(parts) = value.as_array() else {
        return if value["thought"] == true {
            String::new()
        } else {
            limited(value["text"].as_str().unwrap_or(""), 65536)
        };
    };
    let mut text = String::new();
    for p in parts {
        if matches!(
            p["type"].as_str(),
            Some("text" | "input_text" | "output_text") | None
        ) && p["thought"] != true
        {
            if let Some(t) = p["text"].as_str() {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&limited(t, 65536 - text.len().min(65536)));
                if text.len() >= 65536 {
                    break;
                }
            }
        }
    }
    text
}

fn message(out: &mut Vec<Value>, role: &str, body: &Value) {
    let mut text = content(body);
    // MADE appends resolved @references to the wire prompt. Keep the
    // conversation and the local prompt history on the user's own words.
    if role == "user" && text.trim_end().ends_with("--- end project memory ---") {
        if let Some(at) = text.rfind("\n\n--- project memory (") {
            text.truncate(at);
        }
    }
    if !text.trim().is_empty() && !text.starts_with("<system-reminder>") {
        out.push(json!({"role": role, "text": text}));
    }
}

// Preserve missing phase information for legacy logs. A boundary can arrive
// in a later poll, so the renderer resolves those rows after merging batches.
fn assistant_message(out: &mut Vec<Value>, body: &Value, phase: Option<&str>) {
    let at = out.len();
    message(out, "assistant", body);
    if let (Some(row), Some(phase)) = (out.get_mut(at), phase) {
        row["phase"] = json!(phase);
    }
}

fn call(out: &mut Vec<Value>, id: &Value, name: &Value, args: &Value) {
    let Some(name) = name.as_str() else { return };
    // A view call can be the only image record when a CLI omits binary
    // output. A later structured result supersedes this path by call id.
    if matches!(name, "view_image" | "Read" | "read_file") {
        if let Some(path) = local_image(&args["path"]).or_else(|| local_image(&args["file_path"])) {
            image_activity(out, id, false, vec![path]);
            return;
        }
    }
    let mut label = limited(name, 100);
    let agent = matches!(name, "spawn_agent" | "Task" | "Agent");
    if matches!(
        name,
        "exec_command" | "shell_command" | "shell" | "Bash" | "run_shell_command" | "run_command"
    ) {
        if let Some(cmd) = args["cmd"].as_str().or_else(|| args["command"].as_str()) {
            label = limited(cmd, 4096);
        }
    } else if agent {
        if let Some(agent_name) = args["task_name"]
            .as_str()
            .or_else(|| args["subagent_type"].as_str())
        {
            label = limited(agent_name, 100);
        }
    }
    let role = if agent { "agent" } else { "command" };
    // Record a public category for live status. Only the existing safe
    // display label crosses IPC, never the full arguments or tool input.
    let mut entry = json!({"role":role, "id":id.as_str(), "text":label});
    let action = match name {
        "exec_command" | "shell_command" | "shell" | "Bash" | "run_shell_command" | "run_command" | "exec" => "command",
        "Read" | "read_file" | "view_file" | "view_file_outline" => "read",
        "Write" | "Edit" | "MultiEdit" | "apply_patch" | "replace_file_content"
        | "multi_replace_file_content" | "write_to_file" => "edit",
        "Glob" | "Grep" | "grep_search" | "find_by_name" | "search" | "WebSearch" | "web_search" => "search",
        "spawn_agent" | "Task" | "Agent" | "send_message" | "wait_agent" | "followup_task"
        | "close_agent" | "interrupt_agent" | "list_agents" => "coordinate",
        _ => "",
    };
    if !action.is_empty() { entry["action"] = json!(action); }
    out.push(entry);
}

fn result(out: &mut Vec<Value>, id: &Value, body: &Value, failed: bool, bytes: bool) {
    let Some(id) = id.as_str() else { return };
    let images = part_images(body, bytes);
    if !images.is_empty() {
        image_activity(out, &Value::String(id.to_owned()), false, images);
        return;
    }
    let raw = content(body);
    let output = limited(&raw, 8192);
    // A previous poll may own the call. Patch it by id in either case.
    let index = out.iter().rposition(|row| row["id"] == id).unwrap_or_else(|| {
        out.push(json!({"role":"command", "id":id, "text":""}));
        out.len() - 1
    });
    out[index]["output"] = Value::String(output);
    if failed { out[index]["failed"] = json!(true); }
}

// Only accept structured image fields from public transcript events. In
// particular never fetch URLs from responses, Markdown or ordinary chat text.
fn local_image(value: &Value) -> Option<Value> {
    let path = value.as_str()?;
    if path.len() > 4096 || path.contains(['\0', '\n', '\r']) || path.starts_with("data:") {
        return None;
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains("://") && !lower.starts_with("file:///") {
        return None;
    }
    let ext = lower.rsplit_once('.')?.1;
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif"
    )
    .then(|| json!({"path":path}))
}

fn embedded(data: &str, media: Option<&str>, bytes: bool) -> Option<Value> {
    let (mime, payload) = if let Some(uri) = data.strip_prefix("data:") {
        uri.split_once(";base64,")?
    } else {
        let mime = media.unwrap_or_else(|| {
            if data.starts_with("/9j/") {
                "image/jpeg"
            } else if data.starts_with("UklGR") {
                "image/webp"
            } else if data.starts_with("R0lGOD") {
                "image/gif"
            } else {
                "image/png"
            }
        });
        (mime, data)
    };
    if !matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp" | "image/avif"
    ) || payload.is_empty()
        || payload.len() > 22 * 1024 * 1024
        || !payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return None;
    }
    if !bytes {
        // Keep the slot without allocating another copy of a multi-MB data URI.
        // A content fingerprint prevents a rewritten slot reusing an old thumbnail.
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        data.hash(&mut hash);
        return Some(json!({"dataUri":null, "revision":format!("{:x}", hash.finish())}));
    }
    Some(json!({"dataUri":format!("data:{mime};base64,{payload}")}))
}

fn part_image(part: &Value, bytes: bool) -> Option<Value> {
    if part["thought"] == true {
        return None;
    }
    if let Some(inline) = part.get("inlineData") {
        return embedded(inline["data"].as_str()?, Some(inline["mimeType"].as_str()?), bytes);
    }
    match part["type"].as_str()? {
        "local_image" => local_image(&part["path"]),
        "image" if part["source"]["type"] == "base64" => {
            let src = &part["source"];
            embedded(src["data"].as_str()?, Some(src["media_type"].as_str()?), bytes)
        }
        "image" | "input_image" | "output_image" => {
            let uri = part["image_url"].as_str()?;
            if uri.starts_with("data:") {
                embedded(uri, None, bytes)
            } else {
                local_image(&part["image_url"])
            }
        }
        _ => None,
    }
}

fn part_images(body: &Value, bytes: bool) -> Vec<Value> {
    match body.as_array() {
        Some(parts) => parts.iter().filter_map(|part| part_image(part, bytes)).collect(),
        None => part_image(body, bytes).into_iter().collect(),
    }
}

fn image_activity(out: &mut Vec<Value>, id: &Value, generated: bool, images: Vec<Value>) {
    if images.is_empty() {
        return;
    }
    let label = if generated {
        "Generated image"
    } else {
        "Viewed image"
    };
    out.push(json!({"role":"image", "id":id.as_str(), "text":label, "images":images}));
}

fn generation(out: &mut Vec<Value>, p: &Value, bytes: bool) {
    if matches!(
        p["status"].as_str(),
        Some("failed" | "cancelled" | "canceled" | "in_progress")
    ) {
        return;
    }
    let id = p.get("call_id").unwrap_or(&p["id"]);
    let path = p
        .get("saved_path")
        .or_else(|| p.get("savedPath"))
        .and_then(local_image);
    let inline = p["result"].as_str().and_then(|s| embedded(s, None, bytes));
    if let Some(mut image) = inline.or_else(|| path.clone()) {
        if let Some(p) = path {
            image["path"] = p["path"].clone();
        }
        image_activity(out, id, true, vec![image]);
    }
}

fn user_message(out: &mut Vec<Value>, body: &Value, images: Vec<Value>) {
    let before = out.len();
    message(out, "user", body);
    if images.is_empty() {
        return;
    }
    if out.len() == before {
        if !content(body).trim().is_empty() {
            return;
        }
        out.push(json!({"role":"user","text":""}));
    }
    out[before]["images"] = Value::Array(images);
}

// Codex can persist a replacement history, a notification and a completed
// item for one compaction. Never copy their content into public messages.
fn context_compacted(out: &mut Vec<Value>) -> &mut Value {
    let index = out.iter().rposition(|row| row["role"] != "complete")
        .filter(|&i| out[i]["role"] == "event" && out[i]["text"] == "Context compacted")
        .unwrap_or_else(|| {
            out.push(json!({"role":"event","text":"Context compacted"}));
            out.len() - 1
        });
    &mut out[index]
}

fn add_counts(marker: &mut Value, before: Option<u64>, after: Option<u64>) {
    if let (Some(a), Some(b)) = (before, after) {
        if b > 0 && b < a && a <= u32::MAX as u64 && marker["tokensBefore"].is_null() {
            marker["tokensBefore"] = json!(a);
            marker["tokensAfter"] = json!(b);
        }
    }
}

// A Codex follow-up is a reply within the current turn. Keep the public
// question and answer, never the serialized envelope or routing IDs.
fn codex_user(out: &mut Vec<Value>, body: &Value, images: Vec<Value>) {
    let raw = content(body);
    if let Some(inner) = raw.trim().strip_prefix("<send_user_message_question_reply>") {
        let Some(inner) = inner.strip_suffix("</send_user_message_question_reply>") else { return };
        let Ok(value) = serde_json::from_str::<Value>(inner.trim()) else { return };
        let entries = value.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(&value));
        for entry in entries.iter().take(32) {
            let (Some(answer), Some(question)) = (entry["answer"].as_str(), entry["question"].as_str()) else { continue };
            if !answer.trim().is_empty() && !question.trim().is_empty() {
                out.push(json!({"role":"user","text":limited(answer, 65536),"question":limited(question, 4096)}));
            }
        }
        return;
    }
    user_message(out, body, images);
}

#[cfg(test)]
fn codex(out: &mut Vec<Value>, row: &Value) { codex_record(out, row, true); }

fn codex_record(out: &mut Vec<Value>, row: &Value, bytes: bool) {
    // The internal summary can look exactly like a normal assistant reply.
    if row["metadata"]["compaction_output"] == true {
        return;
    }
    let p = &row["payload"];
    let start = out.len();
    match (row["type"].as_str(), p["type"].as_str()) {
        (Some("compacted"), _) if p.is_object() => { context_compacted(out); }
        (Some("event_msg"), Some("context_compacted")) => { context_compacted(out); }
        (Some("event_msg"), Some("user_message")) => {
            let mut images: Vec<Value> = p["images"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().filter(|s| s.starts_with("data:")))
                .filter_map(|s| embedded(s, None, bytes))
                .collect();
            images.extend(
                p["local_images"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(local_image),
            );
            codex_user(out, &p["message"], images);
        }
        (Some("event_msg"), Some("task_complete" | "turn_complete")) => {
            // last_agent_message repeats the answer. Only expose the boundary.
            out.push(json!({"role":"complete","text":""}));
        }
        (Some("event_msg"), Some("item_completed")) => {
            let item = &p["item"];
            match item["type"].as_str() {
                Some("ContextCompaction") => { context_compacted(out); }
                Some("UserMessage") => {
                    codex_user(out, &item["content"], part_images(&item["content"], bytes))
                }
                Some("ImageView") => image_activity(
                    out,
                    &item["id"],
                    false,
                    local_image(&item["path"]).into_iter().collect(),
                ),
                Some("ImageGeneration") => generation(out, item, bytes),
                Some("Extension") if item["kind"] == "image_gen.generation" => {
                    generation(out, item, bytes)
                }
                _ => {}
            }
        }
        (Some("event_msg"), Some("view_image_tool_call")) => image_activity(
            out,
            &p["call_id"],
            false,
            local_image(&p["path"]).into_iter().collect(),
        ),
        (Some("event_msg"), Some("image_generation_end"))
        | (Some("response_item"), Some("image_generation_call")) => generation(out, p, bytes),
        (Some("response_item"), Some("message"))
            if p["role"] == "assistant" && p["phase"] != "analysis" =>
        {
            let phase = match p["phase"].as_str() {
                // An asynchronous update may be labeled final_answer before
                // the turn completes. Only a separate completion can close it.
                _ if p["delivery"] == "async" || p["questions"].is_array() => Some("progress"),
                Some("final_answer") => Some("candidate"),
                Some("commentary" | "partial_answer") => Some("progress"),
                _ => None,
            };
            assistant_message(out, &p["content"], phase);
            image_activity(out, &p["id"], true, part_images(&p["content"], bytes));
        }
        (Some("response_item"), Some("function_call" | "custom_tool_call")) => {
            if matches!(p["name"].as_str(), Some("request_user_input_async" | "message_user.request_user_input_async")) {
                return;
            }
            let args = p["arguments"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            call(
                out,
                &p["call_id"],
                &p["name"],
                args.as_ref().unwrap_or(&p["arguments"]),
            );
        }
        (Some("response_item"), Some("function_call_output" | "custom_tool_call_output")) => {
            result(out, &p["call_id"], &p["output"], p["is_error"] == true || p["status"] == "failed", bytes);
        }
        _ => {}
    }

    // Codex code mode gives the inner view_image its own exec-UUID.
    // The outer tool returns the bytes using a different call ID. Keep
    // this distinction even in the gallery, where text is stripped.
    if let Some(view) = out.get_mut(start).filter(|v| v["role"] == "image" && v["text"] == "Viewed image") {
        if p["type"] == "custom_tool_call_output" {
            view["codexView"] = json!("output");
        } else if view["id"].as_str().and_then(|id| id.strip_prefix("exec-")).is_some_and(valid_id) {
            view["codexView"] = json!("nested");
        }
    }
}

#[cfg(test)]
fn claude(out: &mut Vec<Value>, row: &Value) { claude_record(out, row, true); }

fn claude_record(out: &mut Vec<Value>, row: &Value, bytes: bool) {
    if row["isMeta"] == true || row["isSidechain"] == true || row["isCompactSummary"] == true {
        return;
    }
    if row["type"] == "system" && row["subtype"] == "compact_boundary" {
        let meta = &row["compactMetadata"];
        add_counts(context_compacted(out), meta["preTokens"].as_u64(), meta["postTokens"].as_u64());
        return;
    }
    if (row["type"] == "system" && row["subtype"] == "turn_duration")
        || (row["type"] == "result" && row["subtype"] == "success" && row["is_error"] != true)
    {
        out.push(json!({"role":"complete","text":""}));
        return;
    }
    let Some(role @ ("user" | "assistant")) = row["type"].as_str() else {
        return;
    };
    let body = &row["message"]["content"];
    // Claude logs local slash commands and their console output as user
    // messages. They are control records and can contain private settings.
    if role == "user" && body.as_str().is_some_and(|text| {
        let text = text.trim_start();
        ["<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>", "<command-name>"]
            .iter().any(|tag| text.starts_with(tag))
    }) {
        return;
    }
    let has_tool = body.as_array().is_some_and(|parts| {
        parts.iter().any(|part| matches!(
            part["type"].as_str(),
            Some("tool_use" | "server_tool_use" | "tool_result")
        ))
    });
    let phase = match row["message"]["stop_reason"].as_str() {
        _ if has_tool => Some("progress"),
        Some("end_turn") => Some("final"),
        Some("tool_use" | "pause_turn" | "max_tokens" | "model_context_window_exceeded") => Some("progress"),
        _ => None,
    };
    if role == "user" {
        user_message(out, body, part_images(body, bytes));
    }
    if let Some(parts) = body.as_array() {
        for p in parts {
            match p["type"].as_str() {
                Some("text") if role == "assistant" && p["thought"] != true => {
                    assistant_message(out, &p["text"], phase)
                }
                Some("image") if role == "assistant" => {
                    image_activity(out, &Value::Null, true, part_images(p, bytes))
                }
                Some("tool_use") => call(out, &p["id"], &p["name"], &p["input"]),
                Some("tool_result") => result(out, &p["tool_use_id"], &p["content"], p["is_error"] == true, bytes),
                _ => {}
            }
        }
    } else if role == "assistant" {
        assistant_message(out, body, phase);
    }
}

// Antigravity's transcript is a step log. Only explicit user requests,
// public planner replies and approved tool fields belong in the composer.
fn agy(out: &mut Vec<Value>, row: &Value) {
    if row["status"] != "DONE" {
        return;
    }
    match (row["type"].as_str(), row["source"].as_str()) {
        // CHECKPOINT alone also covers intent-only snapshots. Require a
        // completed system record with an explicit compaction marker.
        (Some("CHECKPOINT"), Some("SYSTEM")) => {
            let body = row["content"].as_str().unwrap_or("").trim();
            if body == "Conversation compacted"
                || body.lines().next() == Some("# Resuming from a compaction")
                || (body.starts_with("<COMPACTED_HISTORY>") && body.ends_with("</COMPACTED_HISTORY>"))
            {
                context_compacted(out);
            }
        }
        // A background command can wake the planner long after its last
        // text-only update. Signal continuation without exposing the body.
        (Some("SYSTEM_MESSAGE"), Some("SYSTEM")) => {
            out.push(json!({"role":"continuation","text":""}));
        }
        (Some("USER_INPUT"), Some("USER_EXPLICIT")) => {
            let Some(raw) = row["content"].as_str() else {
                return;
            };
            // The request may be followed by private workspace metadata.
            let text = if let Some((_, rest)) = raw.split_once("<USER_REQUEST>") {
                let Some((prompt, _)) = rest.split_once("</USER_REQUEST>") else {
                    return;
                };
                prompt.trim_matches(['\r', '\n'])
            } else {
                raw
            };
            message(out, "user", &json!(text));
        }
        (Some("PLANNER_RESPONSE"), Some("MODEL")) => {
            let start = out.len();
            if row["content"].is_string() {
                // DONE closes a single planner step. Even a tool-free step
                // can be an interim report while a background command runs.
                let phase = match &row["tool_calls"] {
                    Value::Null => Some("candidate"),
                    Value::Array(tools) if tools.is_empty() => Some("candidate"),
                    _ => Some("progress"),
                };
                assistant_message(out, &row["content"], phase);
            }
            for tool in row["tool_calls"].as_array().into_iter().flatten() {
                // Checklist updates have their own activity surface.
                if tool["name"] == "update_steps" { continue; }
                // Short transcripts JSON-encode each argument separately.
                let arg = |key: &str| {
                    let raw = tool["args"][key].as_str()?;
                    Some(serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_owned()))
                };
                let args = match tool["name"].as_str() {
                    Some("read_file") => json!({"path":arg("Path")}),
                    Some("run_command") => json!({"command":arg("CommandLine")}),
                    _ => Value::Null,
                };
                call(out, &tool["id"], &tool["name"], &args);
            }
            // Even a checklist-only step rules out an earlier answer.
            if out.len() == start && row["tool_calls"].as_array().is_some_and(|tools| !tools.is_empty()) {
                out.push(json!({"role":"continuation","text":""}));
            }
        }
        _ => {}
    }
}

// The polling response carries tiny references into a validated transcript,
// never the multi-megabyte data URIs themselves. The thumbnail reader repeats
// the same public-record parser for one bounded record on demand.
fn image_slots(rows: &mut [Value]) -> impl Iterator<Item = &mut Value> {
    rows.iter_mut()
        .filter_map(|row| row.get_mut("images")?.as_array_mut())
        .flatten()
        .filter(|im| im.get("dataUri").is_some())
}

fn mark_images(rows: &mut [Value], offset: u64, size: usize) {
    for (index, image) in image_slots(rows).enumerate() {
        image.as_object_mut().unwrap().remove("dataUri");
        image["source"] = json!([offset, size, index]);
    }
}

fn parse_record(cli: &str, bytes: &[u8], out: &mut Vec<Value>) {
    let Ok(row) = serde_json::from_slice::<Value>(bytes) else {
        return;
    };
    parse_with_images(cli, &row, out, true);
}

fn parse_public(cli: &str, row: &Value, out: &mut Vec<Value>) {
    parse_with_images(cli, row, out, false);
}

fn parse_with_images(cli: &str, row: &Value, out: &mut Vec<Value>, bytes: bool) {
    let start = out.len();
    match cli {
        "codex" => codex_record(out, row, bytes),
        "claude" => claude_record(out, row, bytes),
        "agy" => agy(out, row),
        _ => {}
    }
    // Preserve historical timing across reloads. A provider duration takes
    // priority over the difference between public message timestamps.
    for entry in &mut out[start..] {
        if matches!(entry["role"].as_str(), Some("assistant" | "user" | "complete")) {
            if let Some(at) = activity::timestamp(row) { entry["at"] = json!(at); }
        }
        if entry["role"] == "complete" {
            if let Some(ms) = row["payload"]["duration_ms"].as_u64()
                .or_else(|| row["durationMs"].as_u64()).or_else(|| row["duration_ms"].as_u64())
            {
                entry["durationMs"] = json!(ms);
            }
        }
    }
}

fn read_image(cli: &str, path: &Path, [offset, len, index]: [u64; 3]) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    if len == 0
        || len > RECORD_LIMIT
        || offset.saturating_add(len) > file.metadata().map_err(|e| e.to_string())?.len()
    {
        return Err("Invalid chat image reference".into());
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut bytes = vec![0; len as usize];
    file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
    // An on-demand read must begin at a record boundary, never at an
    // arbitrary object nested in an instruction or hidden reasoning block.
    if bytes.last() != Some(&b'\n') {
        return Err("Partial chat record".into());
    }
    if offset > 0 {
        let mut boundary = [0];
        file.seek(SeekFrom::Start(offset - 1))
            .map_err(|e| e.to_string())?;
        file.read_exact(&mut boundary).map_err(|e| e.to_string())?;
        if boundary[0] != b'\n' {
            return Err("Invalid chat image reference".into());
        }
    }
    let mut rows = vec![];
    parse_record(cli, &bytes, &mut rows);
    let data = image_slots(&mut rows)
        .nth(index as usize)
        .map(|im| im["dataUri"].take())
        .ok_or("Chat image unavailable")?;
    Ok(data)
}

// A compaction and its usage samples can straddle separate tail reads.
// Keep only numeric state in this pane's cursor, never a global session cache.
#[derive(Default)]
struct Poll {
    activity: Vec<Value>,
    latest: u64,
    // None outside a boundary. Zero identifies an already handled boundary,
    // so duplicate Codex notifications cannot consume the next turn's usage.
    boundary: Option<u64>,
    // Concurrent tasks share the conversation UUID. Keep fingerprints of
    // the full UUID/slug in this pane's cursor, never task or system text.
    jobs: std::collections::BTreeSet<u64>,
}

fn agy_input(row: &Value) -> Option<u64> {
    row["input_tokens"].as_u64()?.checked_add(row["cache_read_tokens"].as_u64()?)
}

fn agy_job(row: &Value) -> Option<(u64, &str, &'static str)> {
    use std::hash::{Hash, Hasher};
    let (id, state) = match (row["type"].as_str()?, row["source"].as_str()?, row["status"].as_str()?) {
        ("GENERIC", "MODEL", "RUNNING") => {
            let line = row["content"].as_str()?.lines().nth(1)?;
            (line.strip_prefix("Tool is running as a background task with task id: ")?, "running")
        }
        ("SYSTEM_MESSAGE", "SYSTEM", "DONE") => {
            // Only the envelope identifies the sender. A command's stdout
            // may quote another task or include a still-running notice.
            let line = row["content"].as_str()?.lines().nth(3)?;
            let (_, rest) = line.strip_prefix("[Message] timestamp=")?.split_once(" sender=")?;
            let (sender, meta) = rest.split_once(" priority=")?;
            let (_, result) = meta.split_once(" content=Task id \"")?;
            let status = result.strip_prefix(sender)?.strip_prefix("\" ")?;
            if !matches!(status, "finished with result:" | "was canceled with result:") {
                return None;
            }
            (sender, if status.starts_with("was canceled") { "cancelled" } else { "finished" })
        }
        _ => return None,
    };
    let (session, slug) = id.split_once('/')?;
    if !valid_id(session) || slug.is_empty() || slug.len() > 128 ||
        !slug.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
        return None;
    }
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut hash);
    Some((hash.finish(), slug, state))
}

impl Poll {
    fn record(&mut self, cli: &str, row: &Value, out: &mut Vec<Value>) {
        // Use the last context size, never total_token_usage (cumulative spend).
        // Antigravity's next planner response also contains visible text, so
        // finish the marker before appending that response.
        let payload = &row["payload"];
        let sample = match cli {
            "codex" if row["type"] == "event_msg" && payload["type"] == "token_count" =>
                payload["info"]["last_token_usage"]["total_tokens"].as_u64(),
            "agy" if row["type"] == "PLANNER_RESPONSE" && row["source"] == "MODEL"
                && row["status"] == "DONE" => agy_input(row),
            _ => None,
        };
        if let Some(tokens) = sample.filter(|n| *n > 0) {
            if let Some(before) = self.boundary.filter(|&n| n > 0) {
                add_counts(context_compacted(out), Some(before), Some(tokens));
                self.boundary = Some(0);
            }
            self.latest = tokens;
        }

        if cli == "agy" {
            if let Some((id, slug, state)) = agy_job(row) {
                let changed = if state == "running" { self.jobs.insert(id) } else { self.jobs.remove(&id) };
                if changed {
                    self.activity.push(json!({"kind":"job","id":format!("{id:x}"),
                        "name":slug,"state":state,"at":activity::timestamp(row)}));
                }
            }
        }
        let start = out.len();
        parse_public(cli, row, out);
        for entry in &mut out[start..] {
            if !self.jobs.is_empty() && entry["phase"] == "candidate" {
                entry["phase"] = json!("progress");
            }
            if entry["role"] == "event" && entry["text"] == "Context compacted" {
                let before = match cli {
                    "codex" => self.latest,
                    "agy" => agy_input(row).unwrap_or_default(),
                    _ => 0,
                };
                self.boundary.get_or_insert(before);
            } else if entry["role"] != "complete" {
                self.boundary = None;
            }
        }
        activity::collect(cli, row, &mut self.activity);
    }
}

// Commit through the last newline only. A JSONL writer can flush midway
// through a record (including midway through a UTF-8 code point).
fn lines(
    cli: &str, bytes: &[u8], start: u64, skip_first: bool,
    out: &mut Vec<Value>, mut poll: Option<&mut Poll>,
) -> u64 {
    let mut consumed = 0;
    for (i, line) in bytes.split_inclusive(|b| *b == b'\n').enumerate() {
        if line.last() != Some(&b'\n') {
            break;
        }
        if i != 0 || !skip_first {
            let at = out.len();
            if let Ok(row) = serde_json::from_slice::<Value>(line) {
                if let Some(poll) = poll.as_deref_mut() {
                    poll.record(cli, &row, out);
                } else {
                    parse_public(cli, &row, out);
                }
            }
            mark_images(&mut out[at..], start + consumed, line.len());
        }
        consumed += line.len() as u64;
    }
    consumed
}

#[cfg(test)]
fn gallery(cli: &str, path: &Path) -> Result<Value, String> {
    let mut cursor = String::new();
    let mut rows = vec![];
    loop {
        let page = image_index::page(cli, path, &cursor).map_err(|e| e.to_string())?;
        rows.extend_from_slice(page["rows"].as_array().unwrap());
        if page["complete"] == true { return Ok(Value::Array(rows)); }
        cursor = page["cursor"].as_str().unwrap().to_string();
    }
}

fn read_chat(cli: &str, path: &Path, previous: &str) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let size = meta.len();
    let stamp = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let suffix = format!(":{size}:{stamp}");
    if previous.ends_with(&suffix) {
        return Ok(json!({"cursor":previous,"reset":false,"messages":[]}));
    }
    let mut rows = Vec::new();
    let mut reset = true;
    let mut parts = previous.split(':');
    let offset = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let old_size = parts.nth_back(1).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let mut poll = Poll::default();
    if offset <= old_size && old_size > 0 && size > old_size && size - offset <= TAIL {
        reset = false;
        poll.latest = parts.next().and_then(|s| s.parse().ok()).unwrap_or_default();
        poll.boundary = parts.next().and_then(|s| s.parse().ok());
        if cli == "agy" {
            poll.jobs = parts.next().unwrap_or_default().split(',')
                .filter_map(|s| u64::from_str_radix(s, 16).ok()).collect();
        }
    }
    let start = if reset {
        size.saturating_sub(TAIL)
    } else {
        offset
    };
    // A tail can start exactly on a record boundary. Drop a partial
    // record only when the byte before the window is not a newline.
    let mut partial = false;
    if reset && start > 0 {
        let mut previous_byte = [0];
        file.seek(SeekFrom::Start(start - 1)).map_err(|e| e.to_string())?;
        file.read_exact(&mut previous_byte).map_err(|e| e.to_string())?;
        partial = previous_byte[0] != b'\n';
    } else {
        file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    }
    let mut bytes = Vec::new();
    (&mut file).take(size - start)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let committed = start + lines(cli, &bytes, start, partial, &mut rows, Some(&mut poll));
    let boundary = poll.boundary.map(|n| n.to_string()).unwrap_or_default();
    let jobs = poll.jobs.iter().map(|id| format!("{id:x}")).collect::<Vec<_>>().join(",");
    let cursor = format!("{committed}:{}:{boundary}:{jobs}{suffix}", poll.latest);
    let truncated = rows.len() > KEEP || (reset && size > TAIL);
    let is_turn = |r: &Value| matches!(r["role"].as_str(), Some("assistant" | "user"));
    let cut = rows.len().saturating_sub(KEEP);
    // When the whole file fit in this read, use the references already
    // parsed above. Never scan it again merely because text rows were capped.
    let gallery = if reset && start == 0 && cut > 0 {
        image_index::checkpoint(&mut file, &meta, path, committed).ok().map(|cursor| {
            let entries: Vec<_> = rows.iter().filter_map(image_index::media_row).collect();
            json!({"cursor":cursor,"rows":entries})
        })
    } else { None };
    if reset && truncated && !rows[cut..].iter().any(is_turn) {
        // Preserve the most recent text we already parsed, even if a single
        // burst of tools evicted it. Never throw away the newest media rows.
        let mut previous: Vec<_> = rows.drain(..cut).filter(is_turn).rev().take(KEEP / 2).collect();
        previous.reverse();
        if previous.is_empty() && start > 0 {
            previous = history::older_turns(cli, path, start).map_err(|e| e.to_string())?;
        }
        let excess = (previous.len() + rows.len()).saturating_sub(KEEP);
        rows.drain(..excess);
        previous.extend(rows);
        rows = previous;
    } else {
        rows.drain(..cut);
    }
    let status = if reset && rows.iter().all(|row| row["role"] == "complete" || row["role"] == "continuation") {
        "empty"
    } else {
        "available"
    };
    Ok(json!({"cursor":cursor,"status":status,
        "reset":reset,"truncated":truncated,"gallery":gallery,"messages":rows,"activity":poll.activity,
        "backgroundRunning":!poll.jobs.is_empty()}))
}

/// Requested ids come from the scoped session list. A batch never launches
/// the CLI, changes the live pane or scans other projects' conversations.
#[tauri::command]
pub async fn composer_session_summaries(
    cli: String,
    backend: String,
    project_path: String,
    distro: Option<String>,
    session_ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    if !history::valid_target(&cli, &backend, &project_path, distro.as_deref())
        || session_ids.len() > 24 || session_ids.iter().any(|id| !valid_id(id))
    {
        return Err("Invalid chat summary request".into());
    }
    if session_ids.is_empty() { return Ok(Vec::new()); }
    tauri::async_runtime::spawn_blocking(move || {
        history::summaries(&cli, &backend, &project_path, distro.as_deref(), &session_ids)
    }).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn composer_chat_read(
    cli: String,
    backend: String,
    project_path: String,
    session_id: String,
    distro: Option<String>,
    cursor: Option<String>,
    image: Option<[u64; 3]>,
    all_images: Option<bool>,
) -> Result<Value, String> {
    if !valid_id(&session_id) || !history::valid_target(&cli, &backend, &project_path, distro.as_deref()) {
        return Err("Invalid chat session".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = session_root(&cli, &backend, distro.as_deref()).ok_or("Missing CLI profile")?;
        let Some(path) = history::locate(&cli, &root, &project_path, &session_id) else {
            return Ok(json!({"status":"missing","cursor":null,"reset":false,"messages":[]}));
        };
        if let Some(reference) = image {
            return read_image(&cli, &path, reference);
        }
        if all_images == Some(true) {
            return image_index::page(&cli, &path, cursor.as_deref().unwrap_or("")).map_err(|e| e.to_string());
        }
        read_chat(&cli, &path, cursor.as_deref().unwrap_or(""))
    })
    .await
    .map_err(|e| e.to_string())?
}

// Read only simple scalar defaults. An unresolved model is left to the
// CLI's banner. The full config (possibly containing secrets) stays in Rust.
fn model_defaults(cli: &str, text: &str) -> Value {
    let safe = |s: &str| !s.is_empty() && s.len() <= 101 &&
        s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'));
    if cli != "codex" {
        let config: Value = serde_json::from_str(text).unwrap_or_default();
        let model = config["model"].as_str().filter(|s| safe(s));
        let effort = config["effortLevel"].as_str().filter(|s| safe(s));
        let mut defaults = json!({ "model": model, "effort": effort, "hasStatusLine": config.get("statusLine").is_some() });
        // Alt+M sends the opposite of this preference. Never infer the
        // shortcut from an unreadable file or copy arbitrary setting text.
        if cli == "agy" && config.is_object() {
            match config.get("queuedMessages") {
                None => defaults["queuedMessages"] = json!("queue"),
                Some(Value::String(mode)) if matches!(mode.as_str(), "queue" | "send-immediately") => {
                    defaults["queuedMessages"] = json!(mode);
                }
                _ => {}
            }
        }
        return defaults;
    }

    let mut section = "";
    let mut profile = None;
    let mut values = HashMap::new();
    let mut status = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with('[') {
            section = line.split('#').next().unwrap_or("").trim();
            continue;
        }
        let Some((key, raw)) = line.split_once('=') else { continue };
        let key = key.trim();
        let raw = raw.split('#').next().unwrap_or("").trim();
        if section == "[tui]" && key == "status_line" {
            status = serde_json::from_str::<Vec<String>>(&raw.replace('\'', "\"")).ok()
                .filter(|items| items.len() <= 64 && items.iter().all(|s| safe(s)));
            continue;
        }
        if !matches!(key, "profile" | "model" | "model_reasoning_effort") { continue; }
        let Some(value) = raw.strip_prefix('"').and_then(|v| v.strip_suffix('"'))
            .or_else(|| raw.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
            .filter(|s| safe(s)) else { continue };
        if section.is_empty() && key == "profile" {
            profile = Some(format!("[profiles.{value}]"));
        } else if section.is_empty() || section.starts_with("[profiles.") {
            values.insert((section, key), value);
        }
    }
    let get = |key| profile.as_deref().and_then(|p| values.get(&(p, key)))
        .or_else(|| values.get(&("", key))).copied();
    json!({ "model": get("model"), "effort": get("model_reasoning_effort"), "statusLine": status })
}

#[tauri::command]
pub async fn composer_model_defaults(cli: String, backend: String, distro: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (relative, guest_file) = match cli.as_str() {
            "codex" => (".codex/config.toml", r#""${CODEX_HOME:-$HOME/.codex}/config.toml""#),
            "claude" => (".claude/settings.json", r#""${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json""#),
            "agy" => (".gemini/antigravity-cli/settings.json", r#""$HOME/.gemini/antigravity-cli/settings.json""#),
            _ => return Err("Unsupported CLI".into()),
        };
        let mut text = String::new();
        if backend == "wsl" {
            // Fixed shell expressions, in the selected distro as its default
            // user. Never scan other home directories for a matching file.
            let output = super::wsl_command_in(distro.as_deref())
                .args(["--", "sh", "-c", &format!("head -c 1048576 {guest_file} 2>/dev/null")])
                .output().map_err(|e| e.to_string())?;
            if output.status.success() {
                text = String::from_utf8_lossy(&output.stdout).into_owned();
            }
        } else {
            let home = match backend.as_str() {
                "windows" => std::env::var_os("USERPROFILE"),
                "native" => std::env::var_os("HOME"),
                _ => None,
            }.ok_or("Missing CLI home")?;
            let config = match cli.as_str() {
                "codex" => std::env::var_os("CODEX_HOME").map(|p| PathBuf::from(p).join("config.toml")),
                "claude" => std::env::var_os("CLAUDE_CONFIG_DIR").map(|p| PathBuf::from(p).join("settings.json")),
                _ => None,
            }.filter(|p| p.is_absolute()).unwrap_or_else(|| PathBuf::from(home).join(relative));
            if let Ok(file) = File::open(config) {
                file.take(1024 * 1024).read_to_string(&mut text).map_err(|e| e.to_string())?;
            }
        }
        Ok(model_defaults(&cli, &text))
    }).await.map_err(|e| e.to_string())?
}

// The model cache is shared by CLI versions. A second installation can
// replace it with a smaller catalog that omits the running pane's model.
fn codex_picker_models(data: &Value) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let safe = |s: &str| s.len() <= 101 && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    data["models"].as_array().into_iter().flatten().filter_map(|m| {
        if m["visibility"] != "list" { return None; }
        let id = m["slug"].as_str().filter(|s| safe(s))?;
        if !seen.insert(id.to_ascii_lowercase()) { return None; }
        let name = m["display_name"].as_str().map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
            .unwrap_or(id);
        let mut efforts = Vec::new();
        for level in m["supported_reasoning_levels"].as_array().into_iter().flatten() {
            if let Some(e) = level["effort"].as_str().or_else(|| level.as_str()).filter(|s| safe(s)) {
                if !efforts.contains(&e) { efforts.push(e); }
            }
        }
        let default = m["default_reasoning_level"].as_str().filter(|s| efforts.contains(s));
        let fast = m["service_tiers"].as_array().into_iter().flatten().any(|t| t["id"] == "priority")
            || m["additional_speed_tiers"].as_array().into_iter().flatten().any(|t| t == "fast");
        Some(json!({"id":id,"name":name,"efforts":efforts,"defaultEffort":default,"fast":fast}))
    }).collect()
}

fn codex_catalog(live: Option<String>, cache: impl FnOnce() -> Option<Value>) -> Result<Value, String> {
    if let Some(data) = live.and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
        // Never union different versions or expose account-hidden models.
        if data["models"].is_array() {
            return Ok(json!({"models":codex_picker_models(&data),"cached":false}));
        }
    }
    let data = cache().ok_or("Could not read the Codex model list")?;
    let models = codex_picker_models(&data);
    if models.is_empty() { return Err("No cached Codex models".into()); }
    Ok(json!({"models":models,"cached":true}))
}

#[tauri::command]
pub async fn composer_codex_models(
    backend: String,
    distro: Option<String>,
    host: Option<String>,
    username: Option<String>,
    identity_file: Option<String>,
    shell: Option<String>,
) -> Result<Value, String> {
    use crate::cli_install::{model_catalog, AiCli};
    tauri::async_runtime::spawn_blocking(move || {
        let live = model_catalog::read(AiCli::Codex, &backend, distro.clone(), host, username, identity_file, shell);
        codex_catalog(live.ok(), || {
            // No local cache lookup for a remote host.
            if backend == "ssh" { return None; }
            let root = session_root("codex", &backend, distro.as_deref())?;
            let file = File::open(root.join("models_cache.json")).ok()?;
            serde_json::from_reader(std::io::BufReader::new(file.take(16*1024*1024))).ok()
        })
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_live_picker_supersedes_a_smaller_shared_cache_and_keeps_real_efforts() {
        let live = json!({"models":[
            {"slug":"gpt-6.3-astra","display_name":"GPT-6.3-Astra","visibility":"list",
                "supported_reasoning_levels":[{"effort":"high"},{"effort":"ultra"},{"effort":"persistent"}],
                "default_reasoning_level":"ultra","service_tiers":[{"id":"priority"}],"instructions":"private"},
            {"slug":"gpt-6.2-sol","visibility":"list","additional_speed_tiers":["fast"]},
            {"slug":"gpt-6-astra","visibility":"list"},
            {"slug":"gpt-5.6-luna","visibility":"list"},
            {"slug":"gpt-reserve","visibility":"hide"},
            {"slug":"codex-auto-review","visibility":"hide"},
            {"slug":"bad;command","visibility":"list"},
            {"slug":"gpt-6.3-astra","visibility":"list"}
        ]});
        let result = codex_catalog(Some(live.to_string()), || panic!("must not use a stale cache")).unwrap();
        assert_eq!(result["cached"], false);
        assert_eq!(result["models"].as_array().unwrap().len(), 4);
        assert_eq!(result["models"][0], json!({"id":"gpt-6.3-astra","name":"GPT-6.3-Astra",
            "efforts":["high","ultra","persistent"],"defaultEffort":"ultra","fast":true}));
        assert_eq!(result["models"][1]["fast"], true);
        assert_eq!(result["models"][1]["name"], "gpt-6.2-sol");
        assert!(!result.to_string().contains("private"));
    }

    #[test]
    fn codex_picker_falls_back_only_for_failed_catalog_reads() {
        let cache = || Some(json!({"models":[{"slug":"cached","visibility":"list"}]}));
        for failure in [None, Some("bad json".into()), Some("{}".into())] {
            let result = codex_catalog(failure, cache).unwrap();
            assert_eq!(result["cached"], true);
            assert_eq!(result["models"][0]["id"], "cached");
        }
        let empty = codex_catalog(Some(r#"{"models":[]}"#.into()), cache).unwrap();
        assert_eq!(empty["models"], json!([]));
        assert_eq!(empty["cached"], false);
        assert!(codex_catalog(None, || None).is_err());
    }

    #[test]
    fn agy_note_delivery_accepts_only_known_modes() {
        assert_eq!(model_defaults("agy", "{}")["queuedMessages"], "queue");
        for mode in ["queue", "send-immediately"] {
            let config = json!({"queuedMessages":mode,"secret":"private"});
            let result = model_defaults("agy", &config.to_string());
            assert_eq!(result["queuedMessages"], mode);
            assert!(result.get("secret").is_none());
        }
        for text in ["", "{", "null", r#"{"queuedMessages":"unknown"}"#] {
            assert!(model_defaults("agy", text).get("queuedMessages").is_none());
        }
    }

    #[test]
    fn model_defaults_are_profile_aware_and_exclude_unrelated_settings() {
        let config = r#"model = "base"
profile = "work"
model_reasoning_effort = 'high'
[profiles.work]
model = "selected" # override
[profiles.other]
model = "wrong"
[tui]
status_line = ["context-used", "git-branch"]
[mcp_servers.demo.env]
model = "private"
secret = "private"
"#;
        assert_eq!(model_defaults("codex", config), json!({
            "model":"selected", "effort":"high", "statusLine":["context-used","git-branch"]
        }));
        assert_eq!(model_defaults("claude", r#"{"model":"sonnet","secret":"private"}"#),
            json!({"model":"sonnet", "effort":null, "hasStatusLine":false}));
    }

    #[test]
    fn codex_compaction_counts_survive_separate_and_partial_polls() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("made-compact-{}.jsonl", uuid::Uuid::new_v4()));
        let count = |n: u64| json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "last_token_usage":{"total_tokens":n},"total_token_usage":{"total_tokens":8000000}
        }}});
        let mut file = File::create(&path).unwrap();
        writeln!(file, "{}", count(780630)).unwrap();
        let first = read_chat("codex", &path, "").unwrap();
        writeln!(file, "{}", json!({"type":"compacted","payload":{"replacement_history":["private"]}})).unwrap();
        write!(file, "{}", count(69682)).unwrap();
        let second = read_chat("codex", &path, first["cursor"].as_str().unwrap()).unwrap();
        assert_eq!(second["messages"], json!([{"role":"event","text":"Context compacted"}]));
        writeln!(file).unwrap();
        writeln!(file, "{}", json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"ContextCompaction"}}})).unwrap();
        writeln!(file, "{}", count(54165)).unwrap();
        drop(file);
        let last = read_chat("codex", &path, second["cursor"].as_str().unwrap()).unwrap();
        let replay = read_chat("codex", &path, "").unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(last["reset"], false);
        assert_eq!(last["messages"], replay["messages"]);
        assert_eq!(last["messages"], json!([{"role":"event","text":"Context compacted",
            "tokensBefore":780630,"tokensAfter":69682}]));
    }

    #[test]
    fn only_measured_context_reductions_get_counts() {
        let mut poll = Poll::default();
        let mut out = vec![];
        poll.record("codex", &json!({"type":"event_msg","payload":{"type":"token_count",
            "info":{"last_token_usage":{"total_tokens":8000}}}}), &mut out);
        poll.record("codex", &json!({"type":"compacted","payload":{}}), &mut out);
        poll.record("codex", &json!({"type":"event_msg","payload":{"type":"user_message","message":"next"}}), &mut out);
        poll.record("codex", &json!({"type":"event_msg","payload":{"type":"token_count",
            "info":{"last_token_usage":{"total_tokens":1000}}}}), &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0], json!({"role":"event","text":"Context compacted"}));
        for post in [Value::Null, json!(0), json!(10001), json!("123")] {
            out.clear();
            claude(&mut out, &json!({"type":"system","subtype":"compact_boundary",
                "compactMetadata":{"preTokens":10000,"postTokens":post}}));
            assert_eq!(out, [json!({"role":"event","text":"Context compacted"})]);
        }
    }

    #[test]
    fn claude_and_agy_compactions_keep_only_public_counts() {
        let mut out = vec![];
        claude(&mut out, &json!({"type":"system","subtype":"compact_boundary","content":"hidden",
            "compactMetadata":{"preTokens":90000,"postTokens":19000,"other":"hidden"}}));
        assert_eq!(out, [json!({"role":"event","text":"Context compacted","tokensBefore":90000,"tokensAfter":19000})]);
        out.clear();
        let mut poll = Poll::default();
        poll.record("agy", &json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE",
            "content":"# Resuming from a compaction\nprivate summary","input_tokens":14852,"cache_read_tokens":500000}), &mut out);
        poll.record("agy", &json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE",
            "input_tokens":16712,"cache_read_tokens":0,"output_tokens":20,"content":"Reply"}), &mut out);
        assert_eq!(out[0], json!({"role":"event","text":"Context compacted","tokensBefore":514852,"tokensAfter":16712}));
        assert_eq!(out[1]["text"], "Reply");
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn codex_compaction_emits_one_public_boundary_without_the_replacement_history() {
        let marker = json!({"role":"event","text":"Context compacted"});
        let mut out = vec![];
        codex(&mut out, &json!({"type":"event_msg","payload":{
            "type":"item_started","item":{"type":"ContextCompaction"}
        }}));
        codex(&mut out, &json!({"type":"compacted","payload":null}));
        codex(&mut out, &json!({"type":"response_item","metadata":{"compaction_output":true},
            "payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"private"}]}}));
        assert!(out.is_empty());
        for record in [
            json!({"type":"compacted","payload":{"message":"hidden","replacement_history":["private"]}}),
            json!({"type":"event_msg","payload":{"type":"context_compacted"}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"ContextCompaction"}}}),
        ] {
            let mut alone = vec![];
            codex(&mut alone, &record);
            assert_eq!(alone, [marker.clone()]);
            codex(&mut out, &record);
        }
        assert_eq!(out, [marker.clone()]);
        codex(&mut out, &json!({"type":"event_msg","payload":{"type":"user_message","message":"next"}}));
        codex(&mut out, &json!({"type":"event_msg","payload":{"type":"context_compacted"}}));
        assert_eq!(out, [marker.clone(), json!({"role":"user","text":"next"}), marker]);
    }

    #[test]
    fn claude_compaction_excludes_subagents_private_summary_and_partial_steps() {
        let mut out = vec![];
        for body in ["<command-name>/clear</command-name>", "<local-command-stdout>private</local-command-stdout>"] {
            claude(&mut out, &json!({"type":"user","message":{"content":body}}));
        }
        claude(&mut out, &json!({"type":"system","subtype":"compact_boundary","isSidechain":true}));
        claude(&mut out, &json!({"type":"system","subtype":"microcompact_boundary"}));
        claude(&mut out, &json!({"type":"user","message":{"content":"hidden"},"isCompactSummary":true}));
        assert!(out.is_empty());
        claude(&mut out, &json!({"type":"system","subtype":"compact_boundary","content":"hidden"}));
        assert_eq!(out, [json!({"role":"event","text":"Context compacted"})]);
    }

    #[test]
    fn agy_only_accepts_explicit_completed_system_compactions() {
        let mut out = vec![];
        let mut step = json!({"type":"CHECKPOINT","status":"DONE","source":"SYSTEM","content":"snapshot"});
        agy(&mut out, &step);
        step["content"] = json!("<COMPACTED_HISTORY>hidden</COMPACTED_HISTORY>");
        step["status"] = json!("RUNNING");
        agy(&mut out, &step);
        step["status"] = json!("DONE");
        step["source"] = json!("MODEL");
        agy(&mut out, &step);
        assert!(out.is_empty());
        step["source"] = json!("SYSTEM");
        agy(&mut out, &step);
        assert_eq!(out, [json!({"role":"event","text":"Context compacted"})]);
    }

    #[test]
    fn progress_uses_public_timestamps_and_explicit_command_results() {
        let mut out = vec![];
        parse_public("codex", &json!({"timestamp":"2026-12-14T20:01:00Z","type":"event_msg",
            "payload":{"type":"user_message","message":"Run tests"}}), &mut out);
        parse_public("codex", &json!({"type":"response_item","payload":{"type":"function_call",
            "name":"exec_command","call_id":"job","arguments":{"cmd":"npm test"}}}), &mut out);
        parse_public("codex", &json!({"type":"response_item","payload":{"type":"function_call_output",
            "call_id":"job","output":"","status":"failed"}}), &mut out);
        parse_public("codex", &json!({"timestamp":"2026-12-14T20:01:15Z","type":"event_msg",
            "payload":{"type":"task_complete","duration_ms":14300,"last_agent_message":"duplicate"}}), &mut out);
        assert_eq!(out[0]["at"], "2026-12-14T20:01:00Z");
        assert_eq!(out[1]["action"], "command");
        assert_eq!(out[1]["output"], "");
        assert_eq!(out[1]["failed"], true);
        assert_eq!(out[2]["durationMs"], 14300);
        assert_eq!(out[2]["text"], "");
        let mut agy = vec![];
        parse_public("agy", &json!({"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE",
            "created_at":"2026-12-14T19:00:30Z","content":"Check this"}), &mut agy);
        assert_eq!(agy[0]["at"], "2026-12-14T19:00:30Z");
    }

    #[test]
    fn codex_exposes_only_public_messages_and_completed_records() {
        let data = concat!(
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"developer\",\"content\":[{\"type\":\"text\",\"text\":\"hidden\"}]}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"hello\"}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"world\"}]}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"reasoning\",\"content\":\"hidden\"}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"half"
        );
        let mut out = vec![];
        let next = lines("codex", data.as_bytes(), 0, false, &mut out, None);
        assert_eq!(
            out,
            vec![
                json!({"role":"user","text":"hello"}),
                json!({"role":"assistant","text":"world"})
            ]
        );
        assert_eq!(
            &data[next as usize..],
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"half"
        );
    }

    #[test]
    fn codex_async_updates_and_answers_are_never_standalone_final_responses() {
        let mut out = vec![];
        codex(&mut out, &json!({"type":"response_item","payload":{"type":"message","role":"assistant",
            "phase":"final_answer","delivery":"async","content":"Checking the build"}}));
        codex(&mut out, &json!({"type":"response_item","payload":{"type":"function_call",
            "name":"request_user_input_async","arguments":"private"}}));
        let reply = json!([{"question":"Which option?", "answer":"Use B", "questionItemId":"private"}]);
        let text = format!("<send_user_message_question_reply>\n{reply}\n</send_user_message_question_reply>");
        codex(&mut out, &json!({"type":"event_msg","payload":{"type":"item_completed","item":{
            "type":"UserMessage","content":[{"type":"input_text","text":text}]
        }}}));
        codex(&mut out, &json!({"type":"event_msg","payload":{"type":"user_message",
            "message":"<send_user_message_question_reply>invalid"}}));
        assert_eq!(out, [
            json!({"role":"assistant","text":"Checking the build","phase":"progress"}),
            json!({"role":"user","text":"Use B","question":"Which option?"}),
        ]);
    }

    #[test]
    fn codex_distinguishes_progress_and_final_without_repeating_completion_text() {
        let mut out = vec![];
        for phase in ["commentary", "partial_answer", "final_answer", "analysis"] {
            codex(&mut out, &json!({"type":"response_item","payload":{
                "type":"message","role":"assistant","phase":phase,"content":"same"
            }}));
        }
        assert_eq!(out, vec![
            json!({"role":"assistant","text":"same","phase":"progress"}),
            json!({"role":"assistant","text":"same","phase":"progress"}),
            json!({"role":"assistant","text":"same","phase":"candidate"}),
        ]);
        for kind in ["task_complete", "turn_complete"] {
            let mut next = vec![];
            codex(&mut next, &json!({"type":"event_msg","payload":{
                "type":kind,"last_agent_message":"duplicate"
            }}));
            assert_eq!(next, vec![json!({"role":"complete","text":""})]);
        }
    }

    #[test]
    fn claude_retains_explicit_phase_and_does_not_promote_tool_text() {
        let mut out = vec![];
        claude(&mut out, &json!({"type":"assistant","message":{"stop_reason":"tool_use",
            "content":[{"type":"text","text":"Checking"}]}}));
        claude(&mut out, &json!({"type":"assistant","message":{"content":[
            {"type":"text","text":"Running"},
            {"type":"tool_use","id":"cmd","name":"Bash","input":{"command":"ls"}}
        ]}}));
        claude(&mut out, &json!({"type":"assistant","message":{"stop_reason":"end_turn",
            "content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"Answer"}]}}));
        claude(&mut out, &json!({"type":"system","subtype":"turn_duration"}));
        claude(&mut out, &json!({"type":"result","subtype":"error_during_execution"}));
        assert_eq!(out, vec![
            json!({"role":"assistant","text":"Checking","phase":"progress"}),
            json!({"role":"assistant","text":"Running","phase":"progress"}),
            json!({"role":"command","id":"cmd","text":"ls","action":"command"}),
            json!({"role":"assistant","text":"Answer","phase":"final"}),
            json!({"role":"complete","text":""}),
        ]);
    }

    #[test]
    fn agy_background_work_survives_poll_boundaries_and_never_leaks_into_chat() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("made-agy-{}.jsonl", uuid::Uuid::new_v4()));
        let mut file = File::create(&path).unwrap();
        let session = "01234567-89ab-4cde-8abc-0123456789ab";
        let start = |name| json!({"type":"GENERIC","source":"MODEL","status":"RUNNING",
            "content":format!("time\nTool is running as a background task with task id: {session}/{name}\nprivate")});
        let notice = |name, status| json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE",
            "content":format!("private\n\n<message>\n[Message] timestamp=now sender={session}/{name} priority=normal content=Task id \"{session}/{name}\" {status}\nprivate")});
        let answer = |text| json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE",
            "content":text,"tool_calls":[]});
        let mut cursor = String::new();
        let mut append = |rows: Vec<Value>| {
            for row in rows { writeln!(file, "{row}").unwrap(); }
            let batch = read_chat("agy", &path, &cursor).unwrap();
            assert!(!batch.to_string().contains("private"));
            assert!(!batch.to_string().contains(session));
            cursor = batch["cursor"].as_str().unwrap().to_string();
            batch
        };
        let started = append(vec![start("render-frame"), start("test-suite")]);
        assert_eq!(started["backgroundRunning"], true);
        assert_eq!(started["activity"][0]["name"], "render-frame");
        assert_eq!(started["activity"][1]["state"], "running");
        let update = append(vec![answer("First report")]);
        assert_eq!(update["messages"][0]["phase"], "progress");
        let later = append(vec![notice("render-frame", "finished with result:"),
            notice("test-suite", "still running"), answer("Second report")]);
        assert_eq!(later["backgroundRunning"], true);
        assert_eq!(later["activity"][0]["id"], started["activity"][0]["id"]);
        assert_eq!(later["activity"][0]["state"], "finished");
        assert_eq!(later["messages"][2]["phase"], "progress");
        let done = append(vec![notice("test-suite", "was canceled with result:"), answer("Actual answer")]);
        assert_eq!(done["backgroundRunning"], false);
        assert_eq!(done["activity"][0]["state"], "cancelled");
        assert_eq!(done["messages"][0], json!({"role":"continuation","text":""}));
        assert_eq!(done["messages"][1]["phase"], "candidate");
        drop(file);
        let replay = read_chat("agy", &path, "").unwrap();
        std::fs::remove_file(path).unwrap();
        let phases: Vec<_> = replay["messages"].as_array().unwrap().iter()
            .filter_map(|row| row["phase"].as_str()).collect();
        assert_eq!(phases, ["progress", "progress", "candidate"]);
    }

    #[test]
    fn agy_checklist_updates_invalidate_an_earlier_reply_without_showing_a_tool_call() {
        let mut out = vec![];
        agy(&mut out, &json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE",
            "tool_calls":[{"name":"update_steps","args":{"steps":[]}}]}));
        assert_eq!(out, [json!({"role":"continuation","text":""})]);
    }

    #[test]
    fn agy_finished_steps_are_progress_or_provisional_answers() {
        let mut out = vec![];
        agy(&mut out, &json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE",
            "content":"Checking","tool_calls":[{"id":"a","name":"search"}]}));
        agy(&mut out, &json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE",
            "content":"Answer","tool_calls":[]}));
        assert_eq!(out, vec![
            json!({"role":"assistant","text":"Checking","phase":"progress"}),
            json!({"role":"command","id":"a","text":"search","action":"search"}),
            json!({"role":"assistant","text":"Answer","phase":"candidate"}),
        ]);
    }

    #[test]
    fn claude_tools_and_thoughts_remain_separate_from_text() {
        let mut out = vec![];
        claude(
            &mut out,
            &json!({"type":"assistant","message":{"content":[
            {"type":"thinking","thinking":"hidden"},
            {"type":"tool_use","id":"c","name":"Bash","input":{"command":"ls","other":"secret"}}]}}),
        );
        claude(
            &mut out,
            &json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"c","content":"ok"}]}}),
        );
        claude(
            &mut out,
            &json!({"type":"assistant","message":{"content":"shown"}}),
        );
        assert_eq!(
            out,
            vec![
                json!({"role":"command","id":"c","text":"ls","action":"command","output":"ok"}),
                json!({"role":"assistant","text":"shown"})
            ]
        );
    }

    #[test]
    fn hides_only_complete_appended_project_memory_in_user_prompts() {
        let prompt = "Read @STATE\n\n--- project memory (demo, knowledge revision 7) ---\n\nbody\n--- end project memory ---\n";
        let mut rows = vec![];
        message(&mut rows, "user", &json!(prompt));
        message(&mut rows, "assistant", &json!(prompt));
        assert_eq!(rows[0]["text"], "Read @STATE");
        assert_eq!(rows[1]["text"], prompt);
    }

    #[test]
    fn image_history_points_at_the_right_record_and_ignores_hidden_data() {
        let path = std::env::temp_dir().join(format!("made-test-{}.jsonl", uuid::Uuid::new_v4()));
        let records = [
            json!({"type":"event_msg","payload":{"type":"user_message","message":"","images":["data:image/png;base64,QUJD","https://example.invalid/a.png"]}}),
            json!({"type":"response_item","payload":{"type":"reasoning","result":"SElEREVO"}}),
            json!({"type":"response_item","payload":{"type":"function_call","name":"view_image","arguments":"{\"path\":\"/tmp/a.png\"}","call_id":"call"}}),
            json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"call","output":[{"type":"input_image","image_url":"data:image/jpeg;base64,REVG"}]}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"image_gen.generation","id":"img","result":"R0hJ","savedPath":"/tmp/g.png"}}}),
        ];
        let bytes = records.iter().map(|r| format!("{r}\n")).collect::<String>();
        std::fs::write(&path, bytes).unwrap();
        let data = read_chat("codex", &path, "").unwrap();
        assert!(!data.to_string().contains("base64"));
        assert!(!data.to_string().contains("example.invalid"));
        let rows = data["messages"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["role"], "user");
        assert_eq!(rows[1]["images"][0]["path"], "/tmp/a.png");
        assert_eq!(rows[2]["text"], "Viewed image");
        assert_eq!(rows[3]["text"], "Generated image");
        assert_eq!(rows[3]["images"][0]["path"], "/tmp/g.png");
        for (i, encoded) in [(0, "QUJD"), (2, "REVG"), (3, "R0hJ")] {
            let reference = serde_json::from_value(rows[i]["images"][0]["source"].clone()).unwrap();
            let uri = read_image("codex", &path, reference).unwrap();
            assert!(uri.as_str().unwrap().ends_with(encoded));
        }
        assert!(read_image("codex", &path, [10, 0, 0]).is_err());
        assert_eq!(
            gallery("codex", &path).unwrap().as_array().unwrap().len(),
            4
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn codex_nested_view_and_outer_output_keep_their_origin_across_polls() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("made-view-{}.jsonl", uuid::Uuid::new_v4()));
        let mut file = File::create(&path).unwrap();
        let view = json!({"type":"event_msg","payload":{"type":"item_completed","item":{
            "type":"ImageView","id":"exec-12345678-9abc-4def-8123-456789abcdef","path":"/tmp/test.png"}}});
        let output = json!({"type":"response_item","payload":{"type":"custom_tool_call_output",
            "call_id":"call_outer","output":[{"type":"input_image","image_url":"data:image/png;base64,QUJD"}]}});
        writeln!(file, "{view}").unwrap();
        let first = read_chat("codex", &path, "").unwrap();
        assert_eq!(first["messages"][0]["codexView"], "nested");
        writeln!(file, "{output}").unwrap();
        let last = read_chat("codex", &path, first["cursor"].as_str().unwrap()).unwrap();
        assert_eq!(last["messages"][0]["codexView"], "output");
        let source = serde_json::from_value(last["messages"][0]["images"][0]["source"].clone()).unwrap();
        assert_eq!(read_image("codex", &path, source).unwrap(), "data:image/png;base64,QUJD");
        let gallery = gallery("codex", &path).unwrap();
        assert_eq!(gallery[0]["codexView"], "nested");
        assert_eq!(gallery[1]["codexView"], "output");
        assert!(!gallery.to_string().contains("base64"));
        drop(file);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn claude_keeps_images_with_their_own_turns() {
        let mut out = vec![];
        let image = json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"QUJD"}});
        claude(
            &mut out,
            &json!({"type":"user","message":{"content":[image,{"type":"text","text":"Describe this"}]}}),
        );
        claude(
            &mut out,
            &json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"r","content":[image]}]}}),
        );
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["text"], "Describe this");
        assert_eq!(out[0]["images"][0]["dataUri"], "data:image/png;base64,QUJD");
        assert_eq!(out[1]["text"], "Viewed image");
    }

    #[test]
    fn agy_reads_only_the_public_turn_and_ignores_metadata_and_partial_records() {
        let records = [
            json!({"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE",
                "content":"<USER_REQUEST>\nCheck the build\n</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>"}),
            json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","content":"hidden"}),
            json!({"type":"USER_INPUT","source":"SYSTEM","status":"DONE","content":"hidden"}),
            json!({"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE","content":"<USER_REQUEST>hidden"}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"CLEARED","content":"hidden"}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","thinking":"hidden","tool_calls":[
                {"name":"run_command","args":{"CommandLine":"\"npm run build\"","toolSummary":"hidden"}},
                {"name":"read_file","args":{"Path":"/tmp/shot.png"}}
            ]}),
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Passed","thinking":"hidden"}),
        ];
        let bytes = records.iter().map(|r| format!("{r}\n")).collect::<String>();
        let mut out = vec![];
        let partial = format!("{bytes}{{\"source\":\"MODEL\"");
        assert_eq!(
            lines("agy", partial.as_bytes(), 0, false, &mut out, None),
            bytes.len() as u64
        );
        assert_eq!(
            out,
            vec![
                json!({"role":"user","text":"Check the build"}),
                json!({"role":"continuation","text":""}),
                json!({"role":"command","id":null,"text":"npm run build","action":"command"}),
                json!({"role":"image","id":null,"text":"Viewed image","images":[{"path":"/tmp/shot.png"}]}),
                json!({"role":"assistant","text":"Passed","phase":"candidate"}),
            ]
        );
    }

    #[test]
    fn session_id_is_never_an_arbitrary_path() {
        assert!(valid_id("01929226-20f1-74bb-b381-8ab95f1f5c99"));
        assert!(!valid_id("../../secrets"));
        assert!(!valid_id("01929226-20f1-74bb-b381-8ab95f1f5c9/"));
    }
}
