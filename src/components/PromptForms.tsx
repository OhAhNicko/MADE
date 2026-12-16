import { useId, useState } from "react";
import { LuArrowUpRight, LuPin } from "react-icons/lu";
import { projectKey, type LibraryInput, type Project } from "../lib/prompt-library";
import { templateVariables } from "../lib/prompt-workspace";
import { heading } from "../lib/prompt-queue";
import PromptImages from "./PromptImages";

export type ProjectChoice = { key: string; project: Project | null; label: string };
export function PromptForm({ initial, title, projects, folders, busy, onSave, onCancel }: {
  initial: LibraryInput;
  title: string;
  projects: ProjectChoice[];
  folders: string[];
  busy: boolean;
  onSave: (input: LibraryInput) => void;
  onCancel: () => void;
}) {
  const [form,setForm] = useState(initial);
  const listId = useId();
  const names = templateVariables(form.prompts);
  return <form className="mp-form" onSubmit={e => {e.preventDefault(); if (!busy) onSave(form);}}>
    <div className="mp-form-content">
      <strong>{title}</strong>
      <label>Name
        <input autoFocus value={form.title} placeholder={heading(form.prompts[0]) || "Use first line"}
          onChange={e => setForm({...form, title:e.target.value})}/>
      </label>
      <div className="mp-pair">
        <label>Save to
          <select aria-label="Save to" value={projectKey(form.project)} onChange={e => {
            const dest = projects.find(p => p.key === e.target.value);
            if (dest) setForm({...form, project:dest.project});
          }}>
            {projects.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
        </label>
        <label>Folder
          <input aria-label="Folder" list={listId} value={form.folder} placeholder="No folder" onChange={e => setForm({...form,folder:e.target.value})}/>
          <datalist id={listId}>{folders.map(name => <option key={name} value={name}/>)}</datalist>
        </label>
      </div>
      {form.prompts.map((text,i) => <div key={i} className="mp-prompt-body">
        <label>
          {form.kind === "list" ? "Prompt " + (i + 1) : "Prompt"}
          <textarea aria-label={form.kind === "list" ? "Prompt " + (i + 1) : "Prompt"}
            value={text} rows={form.kind === "list" ? 3 : 6} placeholder="Describe the task…"
            onChange={e => setForm({...form, prompts:form.prompts.map((p,j) => i === j ? e.target.value : p)})}/>
        </label>
        <PromptImages images={form.images?.[i]} number={i+1} disabled={busy}
          onRemove={id => setForm({...form, images:form.images?.map((row, j) => i === j ? row.filter(image => image.id !== id) : row)})}/>
      </div>)}
      {form.images?.some(row => row.length > 0) && <small>Images are saved with this list on this device.</small>}
      <small>{names.length ? "Variables · " + names.join(", ") : "Use {{feature}} to fill in a value each time."}</small>
    </div>
    <div className="mp-actions">
      <button type="button" aria-pressed={!!form.pinned} disabled={busy} onClick={() => setForm({...form, pinned:!form.pinned})}>
        <LuPin/>{form.pinned ? "Pinned" : "Pin"}</button>
      <div className="mp-spacer"/>
      <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button className="mp-primary" disabled={busy || form.prompts.some(t => !t.trim())}>
        {form.kind === "list" ? "Save list" : "Save prompt"}</button>
    </div>
  </form>;
}

export function VariableForm({ prompts, action, busy, submit, cancel }: {
  prompts: string[];
  action: string;
  busy: boolean;
  submit: (values: Record<string,string>) => void;
  cancel: () => void;
}) {
  const [values,setValues] = useState<Record<string,string>>(() => Object.create(null));
  const names = templateVariables(prompts);
  const missing = names.some(name => !Object.prototype.hasOwnProperty.call(values,name) || !values[name].trim());
  return <form className="mp-form" onSubmit={e => { e.preventDefault(); if (!missing && !busy) submit(values); }}>
    <div className="mp-form-content">
      <strong>Fill in variables</strong>
      <small>Values apply to this use only.</small>
      {names.map((name,i) => <label key={name}>{name}
        <input autoFocus={!i} value={Object.prototype.hasOwnProperty.call(values,name) ? values[name] : ""}
          onChange={e => setValues({...values,[name]:e.target.value})}/>
      </label>)}
    </div>
    <div className="mp-actions">
      <div className="mp-spacer"/>
      <button type="button" disabled={busy} onClick={cancel}>Cancel</button>
      <button className="mp-primary" disabled={missing || busy}>{action}<LuArrowUpRight/></button>
    </div>
  </form>;
}
