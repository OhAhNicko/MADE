use super::*;
use std::{
    fs,
    path::{Path, PathBuf},
};

struct Scratch {
    temp: PathBuf,
    parent: PathBuf,
    source: PathBuf,
    id: String,
}

impl Scratch {
    fn new() -> Self {
        Self::under(std::env::temp_dir())
    }

    fn under(temp: PathBuf) -> Self {
        let id = uuid::Uuid::new_v4().to_string();
        let parent = temp.join(format!("made-git-test-{id}"));
        let source = parent.join("repo 'one' & two");
        fs::create_dir(&parent).unwrap();
        fs::create_dir_all(source.join("app")).unwrap();
        let repo = Self {
            temp,
            parent,
            source,
            id,
        };
        let git = repo.git();
        git.run(&["init", "--quiet", "-b", "main"]).unwrap();
        git.run(&["config", "core.autocrlf", "false"]).unwrap();
        write(&repo.source, "app/a.txt", "first\n");
        write(&repo.source, "app/b.txt", "second\n");
        write(&repo.source, ".gitignore", "cache/\n");
        git.run(&["add", "-A"]).unwrap();
        git.run(&["commit", "--quiet", "-m", "original"]).unwrap();
        repo
    }

    fn git(&self) -> Git {
        Git::from_path(self.source.to_str().unwrap()).unwrap()
    }

    fn cmd(
        &self,
        action: &str,
        item: Option<Item>,
        rev: Option<&Value>,
        approved: Option<Vec<Item>>,
    ) -> Result<Value> {
        run(
            self.source.join("app").to_string_lossy().into_owned(),
            self.id.clone(),
            action,
            item,
            Some(true),
            rev.map(|v| v["revision"].as_str().unwrap().to_owned()),
            approved,
        )
    }

    fn start(&self, isolated: bool) -> Value {
        run(
            self.source.join("app").to_string_lossy().into_owned(),
            self.id.clone(),
            "create",
            None,
            Some(isolated),
            None,
            None,
        )
        .unwrap()
    }

    fn step(&self, item: Item, file: &str, value: &str) -> Value {
        let state = self.cmd("begin", Some(item), None, None).unwrap();
        write(Path::new(state["path"].as_str().unwrap()), file, value);
        self.cmd("finish", Some(item), None, None).unwrap()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // All fixtures and linked worktrees live beneath this unique test parent.
        let expected = self.temp.join(format!("made-git-test-{}", self.id));
        if self.parent == expected
            && self.parent.is_absolute()
            && self
                .parent
                .symlink_metadata()
                .is_ok_and(|s| s.is_dir() && !s.is_symlink())
        {
            let _ = fs::remove_dir_all(&self.parent);
        }
    }
}

fn write(folder: &Path, path: &str, text: &str) {
    fs::write(folder.join(path), text).unwrap();
}

fn read(folder: &Path, path: &str) -> String {
    fs::read_to_string(folder.join(path)).unwrap()
}

#[test]
fn isolated_subfolder_reverts_restores_and_merges_approved_items_only() {
    let repo = Scratch::new();
    write(&repo.source, "manual.txt", "untouched\n");
    let probe = repo.cmd("probe", None, None, None).unwrap();
    assert_eq!(probe["excludedCount"], 1);
    let run = repo.start(true);
    let work = Path::new(run["path"].as_str().unwrap());
    assert!(work.is_dir());
    assert!(!work.parent().unwrap().join("manual.txt").exists());
    let first = repo.step(0, "a.txt", "feature a\n");
    let second = repo.step(1, "b.txt", "feature b\n");
    assert_eq!(read(&repo.source, "app/a.txt"), "first\n");
    assert_eq!(first["items"][0]["files"], json!(["app/a.txt"]));
    assert!(repo.cmd("discard", Some(0), Some(&first), None).is_err());
    let diff = repo.cmd("diff", Some(0), None, None).unwrap();
    assert!(diff["diff"].as_str().unwrap().contains("+feature a"));
    assert!(diff.get("conflict").is_none(), "{diff}");
    let reverted = repo.cmd("revert", Some(0), Some(&second), None).unwrap();
    assert_eq!(read(work, "a.txt"), "first\n");
    assert_eq!(read(work, "b.txt"), "feature b\n");
    let restored = repo.cmd("restore", Some(0), Some(&reverted), None).unwrap();
    assert_eq!(read(work, "a.txt"), "feature a\n");
    let preview = repo.cmd("diff", None, None, Some(vec![0])).unwrap();
    assert!(preview.get("conflict").is_none(), "{preview}");
    assert!(!preview["diff"].as_str().unwrap().contains("feature b"));
    let merged = repo.cmd("merge", None, Some(&restored), Some(vec![0])).unwrap();
    assert_eq!(merged["approved"], json!([0]));
    assert_eq!(read(&repo.source, "app/a.txt"), "feature a\n");
    assert_eq!(read(&repo.source, "app/b.txt"), "second\n");
    assert_eq!(read(&repo.source, "manual.txt"), "untouched\n");
    assert_eq!(read(work, "b.txt"), "feature b\n");
    assert!(repo.cmd("merge", None, Some(&merged), Some(vec![1])).is_err());
    let dropped = repo.cmd("drop", None, Some(&merged), None).unwrap();
    assert_eq!(dropped["dropped"], true);
    assert!(!work.exists());
    let old = repo.cmd("diff", Some(1), None, None).unwrap();
    assert!(old["diff"].as_str().unwrap().contains("feature b"));
}

#[test]
fn current_session_preserves_unrelated_staged_and_preexisting_edits() {
    let repo = Scratch::new();
    let git = repo.git();
    let original = git.head().unwrap();
    write(&repo.source, "app/b.txt", "staged\n");
    git.run(&["add", "app/b.txt"]).unwrap();
    write(&repo.source, "app/b.txt", "unstaged\n");
    write(&repo.source, "app/a.txt", "local baseline\n");
    let index = git.run(&["ls-files", "--stage"]).unwrap();
    repo.start(false);
    let first = repo.step(0, "a.txt", "work\n");
    let after = repo.cmd("discard", Some(0), Some(&first), None).unwrap();
    assert_eq!(after["items"][0]["state"], "discarded");
    assert_eq!(read(&repo.source, "app/a.txt"), "local baseline\n");
    assert_eq!(read(&repo.source, "app/b.txt"), "unstaged\n");
    assert_eq!(git.run(&["ls-files", "--stage"]).unwrap(), index);
    assert_eq!(git.head().unwrap(), original);
    assert!(repo.cmd("restore", Some(0), Some(&after), None).is_err());
    assert!(repo.cmd("drop", None, Some(&after), None).is_err());
}

#[test]
fn working_overlap_and_stale_reviews_never_overwrite_later_edits() {
    let repo = Scratch::new();
    repo.start(false);
    let step = repo.step(0, "a.txt", "Agent\n");
    write(&repo.source, "app/a.txt", "Manual\n");
    let preview = repo.cmd("diff", Some(0), None, None).unwrap();
    assert!(preview["conflict"].as_str().unwrap().contains("app/a.txt"));
    assert!(repo.cmd("discard", Some(0), Some(&step), None).is_err());
    assert_eq!(read(&repo.source, "app/a.txt"), "Manual\n");
}

#[test]
fn branch_drift_partial_dependencies_and_ignored_drop_are_guarded() {
    let repo = Scratch::new();
    let run = repo.start(true);
    let work = Path::new(run["path"].as_str().unwrap());
    repo.step(0, "a.txt", "feature a\n");
    let second = repo.step(1, "a.txt", "feature a + b\n");
    assert!(repo.cmd("revert", Some(0), Some(&second), None).is_err());
    assert!(repo.cmd("merge", None, Some(&second), Some(vec![1])).is_err());
    assert_eq!(read(work, "a.txt"), "feature a + b\n");
    write(&repo.source, "app/a.txt", "manual\n");
    assert!(repo.cmd("merge", None, Some(&second), Some(vec![0, 1])).is_err());
    assert_eq!(read(&repo.source, "app/a.txt"), "manual\n");
    fs::create_dir(work.join("cache")).unwrap();
    write(work, "cache/secret", "manual file");
    repo.git().run(&["branch", "-m", "renamed"]).unwrap();
    assert!(repo
        .cmd("merge", None, Some(&second), Some(vec![0, 1]))
        .unwrap_err()
        .contains("original branch"));
    let preview = repo.cmd("diff", None, None, None).unwrap();
    let dropped = repo.cmd("drop", None, Some(&second), None).unwrap();
    assert_eq!(preview["recoveryPath"], dropped["recoveryPath"]);
    assert_eq!(
        read(
            Path::new(dropped["recoveryPath"].as_str().unwrap()),
            "app/cache/secret"
        ),
        "manual file"
    );
}

#[test]
fn resume_preserves_the_original_baseline_and_groups_later_clarifications() {
    let repo = Scratch::new();
    let run = repo.start(false);
    let work = Path::new(run["path"].as_str().unwrap());
    let first = repo.cmd("begin", Some(0), None, None).unwrap();
    write(work, "a.txt", "working\n");
    assert_eq!(repo.cmd("begin", Some(0), None, None).unwrap(), first);
    assert!(repo.cmd("begin", Some(1), None, None).is_err());
    assert!(repo.cmd("revert", Some(0), Some(&first), None).is_err());
    let finished = repo.cmd("finish", Some(0), None, None).unwrap();
    assert_eq!(repo.cmd("finish", Some(0), None, None).unwrap(), finished);
    repo.step(1, "b.txt", "b change\n");
    let update = repo.step(0, "a.txt", "adjusted\n");
    let reverted = repo.cmd("revert", Some(0), Some(&update), None).unwrap();
    assert_eq!(read(work, "a.txt"), "first\n");
    assert_eq!(read(work, "b.txt"), "b change\n");
    repo.cmd("restore", Some(0), Some(&reverted), None).unwrap();
    assert_eq!(read(work, "a.txt"), "adjusted\n");
}

#[test]
fn private_snapshots_skip_local_secrets_and_managed_branches_stop_before_staging_them() {
    let repo = Scratch::new();
    repo.start(false);
    write(&repo.source, ".env", "SYNTHETIC=true");
    let state = repo.step(0, "example.txt", "feature\n");
    let commit = state["items"][0]["commit"].as_str().unwrap();
    let tree = repo.git().run(&["ls-tree", "-r", "--name-only", commit]).unwrap();
    assert!(!tree.contains(".env"));
    let other = Scratch::new();
    let work = other.start(true);
    let dir = work["path"].as_str().unwrap();
    other.cmd("begin", Some(0), None, None).unwrap();
    write(Path::new(dir), "private.key", "synthetic");
    let error = other.cmd("finish", Some(0), None, None).unwrap_err();
    assert!(error.contains("private.key"));
    assert_eq!(
        Git::from_path(dir)
            .unwrap()
            .run(&["diff", "--cached", "--name-only"])
            .unwrap(),
        ""
    );
}

#[test]
fn current_session_refuses_staged_overlap_without_changing_users_index() {
    let repo = Scratch::new();
    repo.start(false);
    let state = repo.step(0, "a.txt", "Prompt change\n");
    let git = repo.git();
    git.run(&["add", "app/a.txt"]).unwrap();
    let staged = git.run(&["ls-files", "--stage"]).unwrap();
    assert!(repo
        .cmd("revert", Some(0), Some(&state), None)
        .unwrap_err()
        .contains("overlap"));
    assert_eq!(git.run(&["ls-files", "--stage"]).unwrap(), staged);
    assert_eq!(read(&repo.source, "app/a.txt"), "Prompt change\n");
    assert!(repo.cmd("drop", None, Some(&state), None).is_err());
}

#[test]
fn moved_worktree_or_branch_invalidates_live_status_and_destructive_actions() {
    let repo = Scratch::new();
    let created = repo.start(true);
    let path = created["path"].as_str().unwrap();
    let git = Git::from_path(path).unwrap();
    assert_eq!(repo.cmd("status", None, None, None).unwrap()["dirty"], false);
    write(Path::new(path), "extra.txt", "external\n");
    assert_eq!(repo.cmd("status", None, None, None).unwrap()["dirty"], true);
    assert!(repo.cmd("drop", None, Some(&created), None).is_err());
    git.run(&["branch", "-m", "external-branch"]).unwrap();
    assert!(repo.cmd("status", None, None, None).is_err());
    assert!(repo.cmd("begin", Some(0), None, None).is_err());
    assert!(repo.cmd("drop", None, Some(&created), None).is_err());
    assert_eq!(read(Path::new(path), "extra.txt"), "external\n");
}

#[test]
fn newly_added_binary_and_deleted_files_are_grouped_as_a_single_reversible_feature() {
    let repo = Scratch::new();
    let state = repo.start(true);
    let work = Path::new(state["path"].as_str().unwrap());
    repo.cmd("begin", Some(0), None, None).unwrap();
    let bytes = b"abc\0def\xff\0";
    fs::write(work.join("new [1].bin"), bytes).unwrap();
    fs::remove_file(work.join("b.txt")).unwrap();
    let first = repo.cmd("finish", Some(0), None, None).unwrap();
    let undone = repo.cmd("revert", Some(0), Some(&first), None).unwrap();
    assert_eq!(read(work, "b.txt"), "second\n");
    assert!(!work.join("new [1].bin").exists());
    let restored = repo.cmd("restore", Some(0), Some(&undone), None).unwrap();
    assert_eq!(fs::read(work.join("new [1].bin")).unwrap(), bytes);
    assert!(!work.join("b.txt").exists());
    let discarded = repo.cmd("discard", Some(0), Some(&restored), None).unwrap();
    assert_eq!(discarded["items"][0]["state"], "discarded");
    assert!(!work.join("new [1].bin").exists());
    assert_eq!(read(work, "b.txt"), "second\n");
}

#[cfg(windows)]
#[test]
#[ignore = "requires a running WSL distro with Git"]
fn wsl_unc_stages_checkpoints_and_merges_across_the_native_bridge() {
    let distro = crate::wsl_command()
        .args(["--exec", "printenv", "WSL_DISTRO_NAME"])
        .output()
        .unwrap();
    let text = String::from_utf8(distro.stdout).unwrap();
    let distro = text.trim();
    assert!(distro
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-')));
    let repo = Scratch::under(PathBuf::from(format!("\\\\wsl.localhost\\{distro}\\tmp")));
    let run = repo.start(true);
    let work = Path::new(run["path"].as_str().unwrap());
    assert!(work.is_dir());
    let first = repo.step(0, "a.txt", "WSL feature\n");
    let reverted = repo.cmd("revert", Some(0), Some(&first), None).unwrap();
    assert_eq!(read(work, "a.txt"), "first\n");
    let restored = repo.cmd("restore", Some(0), Some(&reverted), None).unwrap();
    assert_eq!(read(work, "a.txt"), "WSL feature\n");
    let merged = repo.cmd("merge", None, Some(&restored), Some(vec![0])).unwrap();
    assert_eq!(read(&repo.source, "app/a.txt"), "WSL feature\n");
    repo.cmd("drop", None, Some(&merged), None).unwrap();
    assert!(!work.exists());
}
