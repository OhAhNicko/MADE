//! Only validated Antigravity ids and display labels are returned to the webview.
use super::{model_catalog, AiCli};
use serde_json::{json, Value};

const UNAVAILABLE: &str = "Could not read the Antigravity model list";

fn parse(text: &str) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    text.lines().filter_map(|line| {
        let (id, name) = line.split_once('\t')?;
        let (id, name) = (id.trim(), name.trim());
        if id.len() > 101 || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || name.is_empty() || name.len() > 200 || name.chars().any(char::is_control)
            || !seen.insert(id.to_ascii_lowercase())
        {
            return None;
        }
        Some(json!({"id":id, "name":name}))
    }).collect()
}

#[tauri::command]
pub async fn composer_agy_models(
    backend: String,
    distro: Option<String>,
    host: Option<String>,
    username: Option<String>,
    identity_file: Option<String>,
    shell: Option<String>,
) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let text = model_catalog::read(AiCli::Antigravity, &backend, distro, host, username, identity_file, shell)?;
        let models = parse(&text);
        if models.is_empty() { return Err(UNAVAILABLE.into()); }
        Ok(models)
    }).await.map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_keeps_only_safe_tab_separated_models_in_cli_order() {
        let result = parse(concat!(
            "Fetching available models...\n",
            "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\r\n",
            "gemini-4-neon-xhigh\tDuplicate\n",
            "bad;id\tInvalid\n--arg\tInvalid\nother\t\n",
            "invalid\tWith\tcontrol\n",
            "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n",
        ));
        assert_eq!(result, vec![
            json!({"id":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"}),
            json!({"id":"claude-sonnet-5-5-high","name":"Claude Sonnet 5.5 (High)"}),
        ]);
    }
}
