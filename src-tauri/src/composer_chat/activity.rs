//! Sparse activity updates from the same verified transcript and cursor as
//! Chat. Never open child sessions or forward tool arguments and results.
use super::limited;
use serde_json::{json, Value};

fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control))
}

pub(super) fn timestamp(row: &Value) -> Option<&str> {
    row["timestamp"].as_str().or_else(|| row["created_at"].as_str()).filter(|s| {
        s.len() <= 40 && s.bytes().all(|b| b.is_ascii_digit() || b"-T:.+Z".contains(&b))
    })
}

fn start(out: &mut Vec<Value>, id: &str, name: &str, row: &Value, ms: Option<u64>) {
    let name = limited(name.trim(), 100);
    out.push(json!({"kind":"start", "id":id, "name":name, "at":ms.map(Value::from)
        .unwrap_or_else(|| json!(timestamp(row)))}));
}

fn finish(out: &mut Vec<Value>, id: &str, outcome: &str, row: &Value) {
    let mut event = json!({"kind":"finish", "id":id, "outcome":outcome});
    if let Some(at) = timestamp(row) { event["at"] = json!(at); }
    out.push(event);
}

fn boundary(out: &mut Vec<Value>, kind: &str, row: &Value) {
    // A single poll can contain a worker's entire lifetime. Preserve a bounded
    // tail across boundaries, without retaining old questions or checklists.
    out.retain(|e| !matches!(e["kind"].as_str(), Some("questions" | "steps")));
    if out.len() > 128 { out.drain(..out.len() - 128); }
    out.push(json!({"kind":kind,"at":timestamp(row)}));
}

fn codex(out: &mut Vec<Value>, row: &Value) {
    let p = &row["payload"];
    if row["type"] == "response_item" && p["type"] == "function_call" && p["name"] == "followup_task" {
        if let Some(call) = identifier(&p["call_id"]) {
            out.push(json!({"kind":"followup","call":call}));
        }
        return;
    }
    if row["type"] == "response_item" && p["type"] == "message" && p["role"] == "user" {
        // Only a CLI-tagged notification can end an older background task.
        // Ordinary prompt text may contain the same envelope as an example.
        let kinds = &p["internal_chat_message_metadata_passthrough"]["content_item_kinds"];
        for (i, part) in p["content"].as_array().into_iter().flatten().enumerate() {
            if kinds[i] != "multi_agent.subagent_notification" { continue; }
            let Some(body) = part["text"].as_str().map(str::trim)
                .and_then(|s| s.strip_prefix("<subagent_notification>"))
                .and_then(|s| s.strip_suffix("</subagent_notification>")) else { continue };
            let Ok(note) = serde_json::from_str::<Value>(body) else { continue };
            let Some(id) = identifier(&note["agent_path"]) else { continue };
            if note["status"].get("completed").is_some() || note["status"].get("errored").is_some() {
                let outcome = if note["status"].get("errored").is_some() { "failed" } else { "completed" };
                finish(out, id, outcome, row);
                if let Some(event) = out.last_mut() { event["byPath"] = json!(true); }
            }
        }
        return;
    }
    if row["type"] != "event_msg" { return; }
    match p["type"].as_str() {
        Some("task_started" | "turn_started") => boundary(out, "turn", row),
        Some("turn_aborted") => boundary(out, "end", row),
        // The parent can finish while a named worker still runs.
        Some("task_complete" | "turn_complete") => out.push(json!({"kind":"codexComplete"})),
        Some("item_completed") if p["item"]["type"] == "AgentMessage"
            && p["item"]["delivery"] == "async" => {
            let item = &p["item"];
            let Some(id) = identifier(&item["id"]) else { return };
            let Some(questions) = item["questions"].as_array().filter(|q| !q.is_empty() && q.len() <= 32) else { return };
            let mut public = Vec::new();
            for question in questions {
                let Some(title) = question["title"].as_str().filter(|s| !s.trim().is_empty() && s.len() <= 4096) else { return };
                let options = match &question["options"] {
                    Value::Null => &[][..],
                    Value::Array(values) if values.len() <= 32 && values.iter().all(|v|
                        v.as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= 2048)) => values.as_slice(),
                    _ => return,
                };
                public.push(json!({"title":title,"options":options}));
            }
            out.push(json!({"kind":"questions","id":id,"questions":public}));
        }
        Some("item_completed") if p["item"]["type"] == "CollabAgentToolCall" => {
            // Older Codex versions report the child states in a map. The
            // tool's own status can be completed while every child is busy.
            let item = &p["item"];
            let closed = item["tool"] == "close_agent" && item["status"] == "completed";
            for child in item["receiver_thread_ids"].as_array().into_iter().flatten() {
                let Some(id) = identifier(child) else { continue };
                let state = &item["agents_states"][id];
                if closed || state.is_object()
                    || matches!(state.as_str(), Some("shutdown" | "errored" | "not_found"))
                {
                    let outcome = if closed { "closed" }
                        else if state.get("errored").is_some() || state == "errored" { "failed" }
                        else if state.get("completed").is_some() { "completed" }
                        else { "stopped" };
                    finish(out, id, outcome, row);
                } else if matches!(state.as_str(), Some("pending_init" | "running")) {
                    let name = item["receiver_agents"].as_array().into_iter().flatten()
                        .find(|agent| agent["thread_id"] == id)
                        .and_then(|agent| identifier(&agent["agent_nickname"]))
                        .unwrap_or("Agent");
                    start(out, id, name, row, p["started_at_ms"].as_u64());
                }
            }
        }
        Some("item_completed") if p["item"]["type"] == "SubAgentActivity" => {
            let item = &p["item"];
            // The completion has a different item id from the original call.
            let Some(id) = identifier(&item["agent_thread_id"]) else { return };
            match item["kind"].as_str() {
                Some("started" | "interacted") => {
                    let path = identifier(&item["agent_path"]);
                    let name = path.and_then(|path| path.rsplit('/').find(|s| !s.is_empty()))
                        .unwrap_or("Agent");
                    start(out, id, name, row, p["started_at_ms"].as_u64());
                    if let Some(event) = out.last_mut() {
                        if let Some(path) = path { event["path"] = json!(path); }
                        if let Some(call) = identifier(&item["id"]) { event["call"] = json!(call); }
                    }
                    // Both send_message and followup_task emit interacted.
                    // Only the latter starts a new run for a finished child.
                    if item["kind"] == "interacted" {
                        if let Some(event) = out.last_mut() {
                            event["kind"] = json!("interacted");
                        }
                    }
                }
                Some(outcome @ ("completed" | "failed" | "closed" | "cancelled" | "interrupted")) => {
                    finish(out, id, outcome, row);
                }
                _ => {}
            }
        }
        _ => {}
    }
}

fn claude(out: &mut Vec<Value>, row: &Value) {
    if row["isSidechain"] == true || row["isMeta"] == true || row["isCompactSummary"] == true {
        return;
    }
    let message = &row["message"];
    if (row["type"] == "system" && row["subtype"] == "turn_duration")
        || row["type"] == "result"
        || (row["type"] == "assistant" && message["stop_reason"] == "end_turn")
    {
        boundary(out, "end", row);
        return;
    }
    if row["type"] == "user" {
        let body = &message["content"];
        if body.as_str().is_some_and(|s| !s.trim().is_empty() && !s.trim_start().starts_with('<'))
            || body.as_array().is_some_and(|parts| parts.iter().any(|p| p["type"] == "text")
                && !parts.iter().any(|p| p["type"] == "tool_result"))
        {
            boundary(out, "turn", row);
        }
    }
    let Some(parts) = message["content"].as_array() else { return };
    for part in parts {
        if row["type"] == "assistant" && part["type"] == "tool_use"
            && matches!(part["name"].as_str(), Some("Agent" | "Task"))
        {
            let Some(id) = identifier(&part["id"]) else { continue };
            let args = &part["input"];
            let name = identifier(&args["name"]).or_else(|| identifier(&args["subagent_type"]))
                .unwrap_or("Agent");
            start(out, id, name, row, None);
        } else if row["type"] == "user" && part["type"] == "tool_result" {
            // The matching call might have arrived in a previous poll.
            if let Some(id) = identifier(&part["tool_use_id"]) {
                finish(out, id, if part["is_error"] == true { "failed" } else { "completed" }, row);
            }
        }
    }
}

// Antigravity emits a complete replacement snapshot. Some releases
// separately JSON-encode the steps argument. Only the public checklist
// titles and states belong in the pane, never private planner fields.
fn agy_steps(value: &Value) -> Option<Vec<Value>> {
    let decoded;
    let value = if let Some(raw) = value.as_str() {
        if raw.len() > 256 * 1024 { return None; }
        decoded = serde_json::from_str::<Value>(raw).ok()?;
        &decoded
    } else {
        value
    };
    let items = value.as_array()?;
    if items.len() > 128 { return None; }
    items.iter().map(|step| {
        let title = step["title"].as_str()?.split_whitespace().collect::<Vec<_>>().join(" ");
        let status = step["status"].as_str()?;
        if title.is_empty() || !matches!(status, "pending" | "in_progress" | "done" | "skipped" | "failed") {
            return None;
        }
        Some(json!({"title":limited(&title, 512), "status":status}))
    }).collect()
}

fn agy(out: &mut Vec<Value>, row: &Value) {
    if row["status"] != "DONE" { return; }
    match (row["type"].as_str(), row["source"].as_str()) {
        (Some("USER_INPUT"), Some("USER_EXPLICIT")) => boundary(out, "turn", row),
        (Some("PLANNER_RESPONSE"), Some("MODEL")) => {
            // A completed planner step is not a turn boundary. Keep the
            // original start and checklist until the CLI actually goes idle.
            for tool in row["tool_calls"].as_array().into_iter().flatten() {
                if tool["name"] != "update_steps" { continue; }
                if let Some(steps) = agy_steps(&tool["args"]["steps"]) {
                    out.retain(|event| event["kind"] != "steps");
                    out.push(json!({"kind":"steps", "steps":steps}));
                }
            }
        }
        _ => {}
    }
}

pub(super) fn collect(cli: &str, row: &Value, out: &mut Vec<Value>) {
    match cli {
        "codex" => codex(out, row),
        "claude" => claude(out, row),
        "agy" => agy(out, row),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_replaces_steps_and_exposes_only_titles_and_statuses() {
        let mut events = vec![];
        let step = json!({"title":"Run tests", "status":"in_progress", "hidden":"private"});
        let mut row = json!({"type":"PLANNER_RESPONSE", "source":"MODEL", "status":"DONE",
            "thinking":"private", "tool_calls":[{"name":"update_steps","args":{"steps":[step]}}]});
        collect("agy", &row, &mut events);
        assert_eq!(events, [json!({"kind":"steps","steps":[{"title":"Run tests","status":"in_progress"}]})]);
        row["tool_calls"][0]["args"]["steps"] = json!(r#"[{"title":"Run tests","status":"done"}]"#);
        collect("agy", &row, &mut events);
        assert_eq!(events, [json!({"kind":"steps","steps":[{"title":"Run tests","status":"done"}]})]);
        let before = events.clone();
        row["content"] = json!("Still waiting for the checks");
        row["tool_calls"] = json!([]);
        collect("agy", &row, &mut events);
        assert_eq!(events, before);
    }

    #[test]
    fn antigravity_ignores_partial_private_or_malformed_steps() {
        assert!(agy_steps(&json!("not JSON")).is_none());
        assert!(agy_steps(&json!([{"status":"other","title":"do not display"}])).is_none());
        let mut events = vec![];
        for (source, status) in [("SYSTEM","DONE"), ("MODEL","RUNNING")] {
            collect("agy", &json!({"type":"PLANNER_RESPONSE","source":source,"status":status,
                "tool_calls":[{"name":"update_steps","args":{"steps":[]}}]}), &mut events);
        }
        assert!(events.is_empty());
        collect("agy", &json!({"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE"}), &mut events);
        assert_eq!(events, [json!({"kind":"turn","at":null})]);
    }

    #[test]
    fn codex_question_metadata_is_public_and_does_not_finish_the_turn() {
        let mut events = vec![];
        collect("codex", &json!({"type":"event_msg","payload":{"type":"item_completed","item":{
            "id":"ask","type":"AgentMessage","phase":"final_answer","delivery":"async",
            "content":"private","questions":[{"title":"Choose","options":["A","B"]},{"title":"Details?","options":null}]
        }}}), &mut events);
        assert_eq!(events, [json!({"kind":"questions","id":"ask",
            "questions":[{"title":"Choose","options":["A","B"]},{"title":"Details?","options":[]}]})]);
    }

    #[test]
    fn codex_uses_child_identity_across_different_call_ids() {
        let mut events = vec![];
        for kind in ["started", "interacted", "completed", "interrupted"] {
            collect("codex", &json!({"type":"event_msg","payload":{
                "type":"item_completed","started_at_ms":2000,
                "item":{"type":"SubAgentActivity","kind":kind,"id":format!("call-{kind}"),
                    "agent_thread_id":"child-id","agent_path":"/root/reviewer","message":"private"}
            }}), &mut events);
        }
        assert_eq!(events[0], json!({"kind":"start","id":"child-id","name":"reviewer",
            "call":"call-started","path":"/root/reviewer","at":2000}));
        assert_eq!(events[1]["kind"], "interacted");
        assert_eq!(events[1]["call"], "call-interacted");
        assert_eq!(events[2]["outcome"], "completed");
        assert_eq!(events[3]["outcome"], "interrupted");
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn completed_spawn_does_not_finish_a_running_child() {
        let mut events = vec![];
        let mut record = json!({"type":"event_msg","payload":{"type":"item_completed","item":{
            "type":"CollabAgentToolCall","tool":"spawn_agent","status":"completed",
            "receiver_thread_ids":["worker"],"receiver_agents":[{"thread_id":"worker","agent_nickname":"Ada"}],
            "agents_states":{"worker":"running"}
        }}});
        collect("codex", &record, &mut events);
        record["payload"]["item"]["agents_states"]["worker"] = json!({"completed":"private"});
        collect("codex", &record, &mut events);
        assert_eq!(events, [
            json!({"kind":"start","id":"worker","name":"Ada","at":null}),
            json!({"kind":"finish","id":"worker","outcome":"completed"}),
        ]);
    }

    #[test]
    fn only_a_tagged_notification_ends_a_background_agent() {
        let mut events = vec![];
        let text = r#"<subagent_notification>{"agent_path":"worker","status":{"completed":"private"}}</subagent_notification>"#;
        let mut record = json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":text}]}});
        collect("codex", &record, &mut events);
        assert!(events.is_empty());
        record["payload"]["internal_chat_message_metadata_passthrough"] =
            json!({"content_item_kinds":["multi_agent.subagent_notification"]});
        collect("codex", &record, &mut events);
        assert_eq!(events, [json!({"kind":"finish","id":"worker","byPath":true,"outcome":"completed"})]);
    }

    #[test]
    fn ordinary_calls_and_failed_spawns_are_not_agents() {
        let mut events = vec![];
        for payload in [
            json!({"type":"function_call","name":"spawn_agent","call_id":"call-1"}),
            json!({"type":"function_call_output","call_id":"call-1","output":"failed"}),
            json!({"type":"agent_message","message":"3 running"}),
        ] {
            collect("codex", &json!({"type":"response_item","payload":payload}), &mut events);
        }
        assert!(events.is_empty());
    }

    #[test]
    fn claude_tracks_tool_ids_without_copying_prompts_or_results() {
        let mut events = vec![];
        let tool = json!({"type":"tool_use","id":"a","name":"Agent",
            "input":{"name":"check","prompt":"private"}});
        collect("claude", &json!({"type":"assistant","isSidechain":true,
            "message":{"content":[tool]}}), &mut events);
        collect("claude", &json!({"type":"assistant","timestamp":"2026-12-14T12:12:00Z",
            "message":{"content":[tool]}}), &mut events);
        collect("claude", &json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"a","content":"private"}
        ]}}), &mut events);
        assert_eq!(events, [
            json!({"kind":"start","id":"a","name":"check","at":"2026-12-14T12:12:00Z"}),
            json!({"kind":"finish","id":"a","outcome":"completed"}),
        ]);
    }

    #[test]
    fn activity_only_cursor_updates_never_create_chat_messages() {
        let mut messages = vec![];
        let mut poll = super::super::Poll::default();
        let input = concat!(
            r#"{"type":"event_msg","payload":{"type":"task_started"}}"#, "\n",
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"SubAgentActivity","kind":"started","agent_thread_id":"a"}}}"#, "\n",
        );
        let offset = super::super::lines("codex", input.as_bytes(), 0, false, &mut messages, Some(&mut poll));
        assert_eq!(poll.activity.len(), 2);
        let done = b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_aborted\"}}\n";
        super::super::lines("codex", done, offset, false, &mut messages, Some(&mut poll));
        assert!(messages.is_empty());
        assert_eq!(poll.activity[1]["id"], "a");
        assert_eq!(poll.activity.last().unwrap()["kind"], "end");
    }
}
