use super::{Git, Index, Item, Result, Run, State, Step, Value};
use serde_json::json;
use std::collections::BTreeSet;

const PREVIEW_LIMIT: usize = 192 * 1024;

fn overlaps(a: &str, b: &str) -> bool {
    let a = a.trim_end_matches('/');
    let b = b.trim_end_matches('/');
    a == b
        || a.strip_prefix(b).is_some_and(|s| s.starts_with('/'))
        || b.strip_prefix(a).is_some_and(|s| s.starts_with('/'))
}

fn guard(paths: &[String], others: &[String]) -> Result<()> {
    if let Some(path) = paths.iter().find(|p| others.iter().any(|q| overlaps(p, q))) {
        return Err(format!(
            "Other changes overlap {path}. Review this file manually."
        ));
    }
    Ok(())
}

// Compose only the approved deltas in a private index. Each touched file
// must still have its exact preimage. Never rely on fuzzy patch matching to
// decide whether another feature or manual edit would be overwritten.
fn compose(git: &Git, base: &str, steps: &[&Step], reverse: bool) -> Result<String> {
    let index = Index::new(git, base)?;
    let mut tree = base.to_owned();
    for step in steps {
        let (from, to) = if reverse {
            (&step.after, &step.before)
        } else {
            (&step.before, &step.after)
        };
        let files = git.files(from, to)?;
        if files.is_empty() {
            continue;
        }
        if from != &tree {
            guard(&files, &git.files(from, &tree)?)?;
        }
        let patch = git.patch(from, to, true)?;
        index.run(&["apply", "--cached", "--whitespace=nowarn", "-"], Some(&patch))?;
        tree = index.tree()?;
    }
    Ok(tree)
}

impl Run {
    fn steps_for(&self, item: Item) -> Result<Vec<&Step>> {
        let steps: Vec<_> = self.data.steps.iter().filter(|s| s.item == item).collect();
        if steps.is_empty() {
            return Err("This prompt has no checkpoint yet.".into());
        }
        Ok(steps)
    }

    fn selected(&self, approved: &[Item]) -> Result<Vec<&Step>> {
        let set: BTreeSet<_> = approved.iter().copied().collect();
        if set.is_empty()
            || set.len() != approved.len()
            || set.iter().any(|i| self.data.states.get(i) != Some(&State::Kept))
        {
            return Err("Select one or more features that are still present.".into());
        }
        Ok(self.data.steps.iter().filter(|s| set.contains(&s.item)).collect())
    }

    fn can_change(&self) -> Result<Git> {
        self.editable()?;
        let git = self.checked_work()?;
        git.ensure_clear()?;
        if self.data.isolated {
            self.clean_isolated(&git)?;
        }
        Ok(git)
    }

    // Apply to the user's files only after all of the feature's checkpoints
    // have passed preflight, including edits made by a later clarification.
    fn change_patch(&self, git: &Git, item: Item, restore: bool) -> Result<Vec<u8>> {
        let mut steps = self.steps_for(item)?;
        if !restore {
            steps.reverse();
        }
        let before = if self.data.isolated {
            self.data.tip.clone()
        } else {
            Index::snapshot(git)?
        };
        let after = compose(git, &before, &steps, !restore)?;
        let files = git.files(&before, &after)?;
        if files.is_empty() {
            return Err("This feature has no changes to apply.".into());
        }
        if !self.data.isolated {
            let staged = git.run(&["diff", "--cached", "--no-renames", "--name-only", "-z"])?;
            guard(
                &files,
                &staged
                    .split_terminator('\0')
                    .map(str::to_owned)
                    .collect::<Vec<_>>(),
            )?;
        }
        let patch = git.patch(&before, &after, true)?;
        let mut args = vec!["apply", "--check", "--whitespace=nowarn"];
        if self.data.isolated {
            args.push("--index");
        }
        git.bytes(None, &args, Some(&patch))?;
        Ok(patch)
    }

    pub(super) fn change(&mut self, item: Item, action: &str) -> Result<()> {
        let next = match (self.data.states.get(&item), action) {
            (Some(State::Kept), "discard") => State::Discarded,
            (Some(State::Kept), "revert") => State::Reverted,
            (Some(State::Reverted), "restore") => State::Kept,
            _ => return Err("This feature is no longer available for that action.".into()),
        };
        let git = self.can_change()?;
        let patch = self.change_patch(&git, item, next == State::Kept)?;
        let label = format!("MADE {action} prompt {}", item.saturating_add(1));
        let tip = if self.data.isolated {
            git.bytes(None, &["apply", "--index", "--whitespace=nowarn"], Some(&patch))?;
            git.run(&["commit", "--quiet", "--no-verify", "-m", &label])?;
            git.head()?
        } else {
            git.bytes(None, &["apply", "--whitespace=nowarn"], Some(&patch))?;
            self.snapshot(&git, &label)?
        };
        self.data.states.insert(item, next);
        self.data.tip = tip.clone();
        self.save(&tip)
    }

    fn merge_plan(&self, approved: &[Item]) -> Result<(String, String)> {
        if !self.data.isolated {
            return Err("This list ran in your current session.".into());
        }
        self.can_change()?;
        let source = &self.project.source;
        source.ensure_clear()?;
        if source.branch()? != self.data.source_branch {
            return Err("Return to the original branch to merge these changes.".into());
        }
        let head = source.head()?;
        source
            .run(&["merge-base", "--is-ancestor", &self.data.base, &head])
            .map_err(|_| "The original branch no longer includes this run’s starting point.")?;
        let selected = self.selected(approved)?;
        let tree = compose(source, &head, &selected, false)?;
        let files = source.files(&head, &tree)?;
        if files.is_empty() {
            return Err("The selected features have no changes to merge.".into());
        }
        if !source.run(&["diff", "--cached", "--name-only", "-z"])?.is_empty() {
            return Err("The original project has staged changes. Finish those before merging.".into());
        }
        guard(&files, &source.changes(true)?)?;
        Ok((head, tree))
    }

    pub(super) fn merge(&mut self, approved: Vec<Item>) -> Result<()> {
        let (head, tree) = self.merge_plan(&approved)?;
        let source = &self.project.source;
        let commit = source.commit_tree(&tree, &[&head], b"Apply approved prompt list changes\n")?;
        if source.head()? != head || source.branch()? != self.data.source_branch {
            return Err("The original branch changed while preparing this merge.".into());
        }
        source.run(&[
            "merge",
            "--ff-only",
            "--no-autostash",
            "--no-overwrite-ignore",
            &commit,
        ])?;
        self.data.approved = Some(approved);
        self.save(&commit)
    }

    fn can_drop(&self) -> Result<(Git, Option<String>)> {
        if !self.data.isolated {
            return Err("Current-session folders cannot be discarded.".into());
        }
        let git = self.checked_work()?;
        git.ensure_clear()?;
        self.clean_isolated(&git)?;
        let recovery = if !git.changes(true)?.is_empty() {
            let (parent, _) = git.dir.rsplit_once('/').ok_or("Missing worktree parent.")?;
            let destination = format!("{parent}/.made-recovery-{}", self.data.id);
            if std::fs::symlink_metadata(git.display(&destination)).is_ok() {
                return Err("The recovery folder is already in use.".into());
            }
            Some(destination)
        } else {
            None
        };
        Ok((git, recovery))
    }

    pub(super) fn drop_workspace(&mut self) -> Result<()> {
        let (git, recovery) = self.can_drop()?;
        let source = &self.project.source;
        // Even a clean Git worktree can contain ignored local files. Keep
        // that directory and its branch together, outside the active run.
        let retry = |e| format!("Close the run pane and try discarding from the original project. {e}");
        if let Some(path) = recovery {
            source
                .run(&["worktree", "move", "--", &git.dir, &path])
                .map_err(retry)?;
            self.data.recovery_path = Some(git.display(&path));
        } else {
            source
                .run(&["worktree", "remove", "--", &git.dir])
                .map_err(retry)?;
            // Never delete a branch that has advanced since preflight.
            source.run(&[
                "update-ref",
                "-d",
                &format!("refs/heads/{}", self.branch()),
                &self.data.tip,
            ])?;
        }
        self.data.dropped = true;
        self.save(&self.data.tip.clone())
    }

    fn previews(&self, steps: &[&Step]) -> Result<Vec<u8>> {
        let mut bytes = vec![];
        for step in steps {
            bytes.extend(self.project.source.patch(&step.before, &step.after, false)?);
            if bytes.len() > PREVIEW_LIMIT {
                break;
            }
        }
        Ok(bytes)
    }

    pub(super) fn preview(&self, item: Option<Item>, approved: Option<&[Item]>) -> Result<Value> {
        let source = &self.project.source;
        let mut view = self.view()?;
        let mut conflict = None;
        let patch = if let Some(item) = item {
            let steps = self.steps_for(item)?;
            let state = self.data.states[&item];
            if state != State::Discarded {
                conflict = self
                    .can_change()
                    .and_then(|git| self.change_patch(&git, item, state == State::Reverted))
                    .err();
            }
            self.previews(&steps)?
        } else if let Some(approved) = approved {
            match self.merge_plan(approved) {
                Ok((head, tree)) => source.patch(&head, &tree, false)?,
                Err(reason) => {
                    conflict = Some(reason);
                    self.previews(&self.selected(approved)?)?
                }
            }
        } else {
            match self.can_drop() {
                Ok((git, Some(path))) => view["recoveryPath"] = json!(git.display(&path)),
                Ok(_) => {}
                Err(reason) => conflict = Some(reason),
            }
            source.patch(&self.data.base, &self.data.tip, false)?
        };
        if self.data.pending.is_some() {
            conflict = Some("A prompt is still in progress.".to_owned());
        }
        if let Some(reason) = conflict {
            view["conflict"] = json!(reason);
        }
        view["truncated"] = json!(patch.len() > PREVIEW_LIMIT);
        view["diff"] = json!(String::from_utf8_lossy(&patch[..patch.len().min(PREVIEW_LIMIT)]));
        Ok(view)
    }
}
