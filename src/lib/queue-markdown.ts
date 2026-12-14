import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

export async function saveMarkdown(filename: string, title: string, content: string) {
  if (!isTauri()) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    return;
  }
  const path = await save({ title, defaultPath: filename, filters: [{ name: "Markdown", extensions: ["md"] }] });
  if (path) await invoke("write_file", { path, content });
}
