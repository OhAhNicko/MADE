import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

export const saveMarkdown = (filename: string, title: string, content: string) =>
  saveTextFile(filename, title, content, "Markdown", "md", "text/markdown");

export const savePromptExport = (content: string) =>
  saveTextFile("made-prompts.json", "Export prompts", content, "Prompt library", "json", "application/json");

async function saveTextFile(filename: string, title: string, content: string, name: string, extension: string, mime: string) {
  if (!isTauri()) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([content], { type: mime + ";charset=utf-8" }));
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    return;
  }
  const path = await save({ title, defaultPath: filename, filters: [{ name, extensions: [extension] }] });
  if (path) await invoke("write_file", { path, content });
}
