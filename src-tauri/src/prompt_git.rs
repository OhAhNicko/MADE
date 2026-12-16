//! A list owns its checkpoints, never the source project's index. A private
//! Git ref keeps the checkpoint objects and their metadata reachable across
//! restarts, including after the isolated branch has been removed.
mod git;
mod review;
#[cfg(test)]
mod tests;

use git::{Git, Index};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

type Result<T> = std::result::Result<T, String>;
type Item = u32;

#[derive(Serialize, Deserialize)]
struct Pending {
    item: Item,
    before: String,
}

#[derive(Serialize, Deserialize)]
struct Step {
    item: Item,
    before: String,
    after: String,
    files: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum State {
    Kept,
    Discarded,
    Reverted,
}

#[derive(Serialize, Deserialize)]
struct Ledger {
    id: String,
    source: String,
    prefix: String,
    source_branch: String,
    base: String,
    isolated: bool,
    tip: String,
    pending: Option<Pending>,
    steps: Vec<Step>,
    states: BTreeMap<Item, State>,
    approved: Option<Vec<Item>>,
    dropped: bool,
    recovery_path: Option<String>,
}

struct Project {
    directory: String,
    source: Git,
    prefix: String,
}

impl Project {
    fn open(directory: String) -> Result<Self> {
        let git = Git::from_path(&directory)?;
        let top = git.run(&["rev-parse", "--show-toplevel"])?;
        let prefix = git.run(&["rev-parse", "--show-prefix"])?;
        if top.is_empty() || top.chars().any(char::is_control) || prefix.chars().any(char::is_control) {
            return Err("The repository root is not a supported path.".into());
        }
        Ok(Self {
            directory,
            source: git.at(top),
            prefix,
        })
    }

    fn probe(&self) -> Result<Value> {
        let base = self.source.head()?;
        let branch = self.source.branch()?;
        self.source.ensure_clear()?;
        let files = self.source.changes(false)?;
        Ok(json!({
            "root": self.directory, "available":true, "branch":branch, "base":base,
            "dirty":!files.is_empty(), "excludedCount":files.len(), "excluded":&files[..files.len().min(25)]
        }))
    }
}

struct Run {
    project: Project,
    reference: String,
    revision: String,
    data: Ledger,
}

fn valid_oid(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|c| c.is_ascii_hexdigit())
}

impl Run {
    fn branch(&self) -> String {
        if self.data.isolated {
            format!("made/prompts/{}", self.data.id)
        } else {
            self.data.source_branch.clone()
        }
    }

    // Neither the caller nor persisted JSON chooses the path to be deleted.
    // It is always a sibling of the source repository with a validated UUID.
    fn work(&self) -> Result<Git> {
        let source = &self.project.source;
        if !self.data.isolated {
            return Ok(source.clone());
        }
        let (parent, leaf) = source
            .dir
            .rsplit_once('/')
            .ok_or("Choose a project with a parent folder.")?;
        if leaf.is_empty() {
            return Err("Cannot put an isolated worktree beside a filesystem root.".into());
        }
        Ok(source.at(format!("{parent}/.made-prompts-{}", self.data.id)))
    }

    fn checked_work(&self) -> Result<Git> {
        if self.data.dropped {
            return Err("This worktree was discarded.".into());
        }
        let git = self.work()?;
        if git.branch()? != self.branch() {
            return Err("The active branch changed. Return to the run's branch before continuing.".into());
        }
        if self.data.isolated {
            let args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
            if git.run(&["rev-parse", "--show-toplevel"])? != git.dir
                || git.run(&args)? != self.project.source.run(&args)?
            {
                return Err("This folder is no longer the linked worktree for this run.".into());
            }
        }
        Ok(git)
    }

    fn open(project: Project, id: String, create: Option<bool>) -> Result<Self> {
        let parsed = uuid::Uuid::parse_str(&id).map_err(|_| "Invalid run identifier.")?;
        if parsed.to_string() != id {
            return Err("Invalid run identifier.".into());
        }
        let reference = format!("refs/made/prompt-runs/{id}");
        let source = &project.source;
        if let Ok(revision) = source.run(&["rev-parse", "--verify", &reference]) {
            if !valid_oid(&revision) {
                return Err("Invalid checkpoint reference.".into());
            }
            let raw = source.run(&["cat-file", "commit", &revision])?;
            let (_, body) = raw.split_once("\n\n").ok_or("Invalid checkpoint metadata.")?;
            let data: Ledger = serde_json::from_str(body).map_err(|_| "Invalid checkpoint metadata.")?;
            if data.id != id
                || data.source != source.dir
                || data.prefix != project.prefix
                || !valid_oid(&data.base)
                || !valid_oid(&data.tip)
                || data.pending.as_ref().is_some_and(|p| !valid_oid(&p.before))
                || data.steps.iter().any(|s| {
                    !valid_oid(&s.before) || !valid_oid(&s.after) || !data.states.contains_key(&s.item)
                })
            {
                return Err("The saved checkpoints do not match this project.".into());
            }
            if create.is_some_and(|isolated| isolated != data.isolated) {
                return Err("The run already has a different workspace.".into());
            }
            let existing = Self {
                project,
                reference,
                revision,
                data,
            };
            if create.is_some() {
                existing.editable()?;
                existing.checked_work()?;
            }
            return Ok(existing);
        }
        let isolated = create.ok_or("No Git checkpoint exists for this run.")?;
        source.ensure_clear()?;
        let base = source.head()?;
        let data = Ledger {
            id,
            source: source.dir.clone(),
            prefix: project.prefix.clone(),
            source_branch: source.branch()?,
            base: base.clone(),
            isolated,
            tip: base.clone(),
            pending: None,
            steps: vec![],
            states: BTreeMap::new(),
            approved: None,
            dropped: false,
            recovery_path: None,
        };
        let mut run = Self {
            project,
            reference,
            revision: "0".repeat(base.len()),
            data,
        };
        if isolated {
            let work = run.work()?;
            // Refuse to reuse a pre-existing directory, even an empty one.
            if std::fs::symlink_metadata(work.display(&work.dir)).is_ok() {
                return Err("This worktree path already exists.".into());
            }
            if !run.project.prefix.is_empty() {
                let path = format!("{base}:{}", run.project.prefix.trim_end_matches('/'));
                if run.project.source.run(&["cat-file", "-t", &path]).as_deref() != Ok("tree") {
                    return Err("This folder is not in the last commit. Choose Current session.".into());
                }
            }
            run.project.source.run(&[
                "worktree",
                "add",
                "--quiet",
                "-b",
                &run.branch(),
                "--",
                &work.dir,
                &base,
            ])?;
        }
        run.save(&base)?;
        Ok(run)
    }

    fn save(&mut self, anchor: &str) -> Result<()> {
        let source = &self.project.source;
        let json = serde_json::to_vec(&self.data).map_err(|e| e.to_string())?;
        let tree = source.run(&["rev-parse", "--verify", &format!("{anchor}^{{tree}}")])?;
        let mut parents = vec![anchor];
        if !self.revision.bytes().all(|c| c == b'0') {
            parents.push(&self.revision);
        }
        let next = source.commit_tree(&tree, &parents, &json)?;
        source.run(&["update-ref", "--no-deref", &self.reference, &next, &self.revision])?;
        self.revision = next;
        Ok(())
    }

    fn snapshot(&self, git: &Git, label: &str) -> Result<String> {
        let tree = Index::snapshot(git)?;
        git.commit_tree(&tree, &[&git.head()?], label.as_bytes())
    }

    fn begin(&mut self, item: Item) -> Result<()> {
        self.editable()?;
        let git = self.checked_work()?;
        if let Some(p) = &self.data.pending {
            return if p.item == item {
                Ok(())
            } else {
                Err("Finish the previous checkpoint first.".into())
            };
        }
        git.ensure_clear()?;
        let before = if self.data.isolated {
            self.clean_isolated(&git)?;
            self.data.tip.clone()
        } else {
            self.snapshot(&git, "Before prompt")?
        };
        self.data.pending = Some(Pending {
            item,
            before: before.clone(),
        });
        self.save(&before)
    }

    fn finish(&mut self, item: Item) -> Result<()> {
        self.editable()?;
        let Some(pending) = &self.data.pending else {
            return if self.data.steps.last().is_some_and(|s| s.item == item) {
                Ok(())
            } else {
                Err("Begin this prompt's checkpoint first.".into())
            };
        };
        if pending.item != item {
            return Err("Another prompt owns this checkpoint.".into());
        }
        let before = pending.before.clone();
        let git = self.checked_work()?;
        git.ensure_clear()?;
        let label = format!("MADE prompt checkpoint {}", item.saturating_add(1));
        let after = if self.data.isolated {
            git.run(&["merge-base", "--is-ancestor", &before, "HEAD"])
                .map_err(|_| "The worktree branch history changed outside this run.")?;
            // An agent may have made its own commit inside this turn.
            if let Some(path) = git.files(&before, "HEAD")?.iter().find(|p| git::sensitive(p)) {
                return Err(format!(
                    "Review the committed sensitive file {path} before continuing."
                ));
            }
            git.stage_changes(None)?;
            git.run(&["commit", "--quiet", "--allow-empty", "--no-verify", "-m", &label])?;
            git.head()?
        } else {
            self.snapshot(&git, &label)?
        };
        let files = git.files(&before, &after)?;
        // A fresh revision after a removed feature must never bring back
        // the discarded patch when the new revision is later approved.
        if self.data.states.get(&item).is_some_and(|s| *s != State::Kept) {
            self.data.steps.retain(|step| step.item != item);
        }
        self.data.steps.push(Step {
            item,
            before,
            after: after.clone(),
            files,
        });
        self.data.pending = None;
        self.data.states.insert(item, State::Kept);
        self.data.tip = after.clone();
        self.save(&after)
    }

    fn editable(&self) -> Result<()> {
        if self.data.approved.is_some() || self.data.dropped {
            return Err("This run was already merged or discarded.".into());
        }
        Ok(())
    }

    fn clean_isolated(&self, git: &Git) -> Result<()> {
        if git.head()? != self.data.tip || !git.changes(false)?.is_empty() {
            return Err(
                "The isolated worktree has changes outside its checkpoints. Review them before continuing."
                    .into(),
            );
        }
        Ok(())
    }

    fn view(&self) -> Result<Value> {
        let work = self.work()?;
        let path = if self.data.isolated {
            let nested = format!("{}/{}", work.dir, self.project.prefix);
            work.display(nested.trim_end_matches('/'))
        } else {
            self.project.directory.clone()
        };
        let mut items = vec![];
        for (&item, state) in &self.data.states {
            let mut files = BTreeSet::new();
            let mut commit = "";
            for step in self.data.steps.iter().filter(|s| s.item == item) {
                files.extend(step.files.iter());
                commit = &step.after;
            }
            items.push(json!({"item":item, "state":state, "files":files, "commit":commit}));
        }
        let mut data = json!({
            "root":self.project.directory, "path":path, "branch":self.branch(),
            "sourceBranch":self.data.source_branch, "base":self.data.base,
            "isolated":self.data.isolated, "revision":self.revision, "items":items,
            "merged":self.data.approved.is_some(), "dropped":self.data.dropped,
        });
        if let Some(p) = &self.data.pending {
            data["activeItem"] = json!(p.item);
        }
        if let Some(path) = &self.data.recovery_path {
            data["recoveryPath"] = json!(path);
        }
        if let Some(approved) = &self.data.approved {
            data["approved"] = json!(approved);
        }
        Ok(data)
    }
}

fn run(
    directory: String,
    run_id: String,
    action: &str,
    item: Option<Item>,
    isolated: Option<bool>,
    expected: Option<String>,
    approved: Option<Vec<Item>>,
) -> Result<Value> {
    let project = Project::open(directory);
    if action == "probe" {
        return Ok(project.and_then(|p| p.probe()).unwrap_or_else(|reason|
            json!({"available": false, "dirty":false, "branch":"", "reason":reason, "excluded":[], "excludedCount":0})));
    }
    let create = (action == "create").then_some(isolated.unwrap_or(false));
    let mut run = Run::open(project?, run_id, create)?;
    let number = || item.ok_or_else(|| "Choose a prompt.".to_string());
    match action {
        "create" => {}
        "status" if run.data.dropped => {}
        "status" => {
            let git = run.checked_work()?;
            let mut view = run.view()?;
            view["dirty"] = json!(
                !git.changes(false)?.is_empty() || (run.data.isolated && git.head()? != run.data.tip)
            );
            return Ok(view);
        }
        "begin" => run.begin(number()?)?,
        "finish" => run.finish(number()?)?,
        "diff" => return run.preview(item, approved.as_deref()),
        "discard" | "revert" | "restore" | "merge" | "drop" => {
            if expected.as_ref() != Some(&run.revision) {
                return Err("The run changed. Review the latest diff before continuing.".into());
            }
            if run.data.pending.is_some() {
                return Err("A prompt is still in progress.".into());
            }
            match action {
                "drop" => run.drop_workspace()?,
                "merge" => run.merge(approved.ok_or("Select the features to merge.")?)?,
                _ => run.change(number()?, action)?,
            }
        }
        _ => return Err("Unknown prompt workspace action.".into()),
    }
    run.view()
}

#[tauri::command]
pub async fn prompt_git(
    directory: String,
    run_id: String,
    action: String,
    item: Option<u32>,
    isolated: Option<bool>,
    expected: Option<String>,
    approved: Option<Vec<u32>>,
) -> Result<Value> {
    // Serialize the short Git transactions, never the time the agent spends
    // on a task. The refs also carry a compare-and-swap revision.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(|_| "Git workspace state is unavailable.")?;
        run(directory, run_id, &action, item, isolated, expected, approved)
    })
    .await
    .map_err(|e| e.to_string())?
}
