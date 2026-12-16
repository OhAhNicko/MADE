import type { RowCtx } from "../context";
import { chatPromptText, promptAction, type PromptAction } from "../prompt-actions.ts";
import type { MenuGroup, MenuItemSpec } from "../types";

// Keep the actual ID (or full chat text) in a main-window closure. The
// overlay only receives the display label and a fixed action ID.
export function promptMenu(ctx: RowCtx): MenuGroup[] {
  const terminalId = ctx.data.ctxTerminalId;
  const kind = ctx.data.ctxPromptKind;
  const area = kind === "builder" ? "builder" : "library";
  const target = ctx.role === "composer-chat" ? chatPromptText(ctx.label) : ctx.id;
  const item = (name: PromptAction, label: string, iconId?: string, blocked?: string): MenuItemSpec => {
    const handler = promptAction(terminalId, area, name);
    const reason = blocked ?? (handler ? handler.disabledReason : "This action is currently unavailable");
    return {
      id: "prompts." + name, label, iconId,
      danger: name === "delete" || name === "deleteSent" || name === "remove",
      unavailable: reason ? { reason } : undefined,
      run: () => {
        if (!reason) promptAction(terminalId, area, name)?.(target);
      },
    };
  };

  if (ctx.role === "composer-chat") {
    if (!terminalId || !target || !promptAction(terminalId, "library", "saveChat")) return [];
    return [{ id: "target", items: [item("saveChat", "Save prompt…", "save-config")] }];
  }

  switch (kind) {
    case "panel":
      return [{ id: "target", items: [
        item("new", "New prompt…", "file-plus"),
        item("saveDraft", "Save current draft…", "save-config"),
      ] }];
    case "saved":
    case "list":
      return [
        { id: "target", items: [
          kind === "list" ? item("useList", "Open in Prompt lists", "folder-open")
            : item("insert", "Insert in composer", "paste"),
          item("edit", kind === "list" ? "Edit list…" : "Edit prompt…", "rename"),
          item("pin", ctx.data.ctxPinned === "1" ? "Unpin" : "Pin to top", "pin"),
          item("copy", kind === "list" ? "Copy list" : "Copy prompt", "copy"),
          item("duplicate", "Duplicate", "duplicate"),
          item("move", "Move…", "folder-open"),
        ] },
        { id: "view", items: [item("delete", kind === "list" ? "Delete list…" : "Delete prompt…", "trash")] },
      ];
    case "sent":
      return [
        { id: "target", items: [
          item("insertSent", "Insert in composer", "paste"),
          item("saveSent", "Save prompt…", "save-config"),
          item("copySent", "Copy prompt", "copy"),
        ] },
        { id: "view", items: [item("deleteSent", "Remove from history…", "trash")] },
      ];
    case "builder":
      return [
        { id: "target", items: [
          item("togglePreview", ctx.data.ctxPreview === "editing" ? "Done editing"
            : ctx.data.ctxPreview === "expanded" ? "Collapse prompt" : "Expand prompt"),
          item("attachImage", "Add image from gallery…"),
          item("copy", "Copy prompt", "copy"),
          item("up", "Move up", undefined, ctx.data.ctxFirst === "1" ? "Already first" : undefined),
          item("down", "Move down", undefined, ctx.data.ctxLast === "1" ? "Already last" : undefined),
        ] },
        { id: "view", items: [item("remove", "Remove from list…", "trash")] },
      ];
    default:
      return [];
  }
}
