import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export interface EditorLocation {
  filePath: string;
  lineNumber?: number;
  columnNumber?: number;
}

/** Link coordinates are one-based. Resolve them against the live document
 * so edits and folds are respected without a reload or an undo step. */
export function revealEditorLocation(view: EditorView, target: EditorLocation) {
  const { lineNumber, columnNumber } = target;
  if (!lineNumber || !Number.isSafeInteger(lineNumber) || lineNumber < 1) return;
  const doc = view.state.doc;
  const line = doc.line(Math.min(lineNumber, doc.lines));
  const column = columnNumber && Number.isSafeInteger(columnNumber) && columnNumber > 0 ? columnNumber : 1;
  const anchor = Math.min(line.to, line.from + column - 1);
  view.dispatch({
    selection: { anchor },
    effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    annotations: Transaction.addToHistory.of(false),
  });
}
