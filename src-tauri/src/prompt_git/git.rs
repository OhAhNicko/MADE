//! Git plumbing for a local path or a WSL path. No shell is involved, even
//! for a patch with unusual file names or a working directory with quotes.
use super::Result;
use std::io::Write;
use std::process::{Command, Stdio};

pub(super) fn sensitive(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    let name = path.rsplit('/').next().unwrap_or_default();
    path.split('/')
        .any(|part| matches!(part, ".ssh" | ".aws" | ".gnupg" | ".kube"))
        || matches!(
            name,
            ".env"
                | ".envrc"
                | ".npmrc"
                | ".pypirc"
                | ".netrc"
                | "id_rsa"
                | "id_ed25519"
                | "id_dsa"
                | "id_ecdsa"
                | "credentials.json"
                | "secrets.json"
        )
        || (name.starts_with(".env.") && !matches!(name, ".env.example" | ".env.sample" | ".env.template"))
        || [".pem", ".key", ".pfx", ".p12", ".keystore"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

#[derive(Clone)]
pub(super) struct Git {
    pub dir: String,
    distro: Option<String>,
}

impl Git {
    pub fn from_path(directory: &str) -> Result<Self> {
        if directory.is_empty() || directory.chars().any(char::is_control) {
            return Err("Choose a local Git project.".into());
        }
        let (distro, dir) = if let Some((name, path)) = crate::parse_wsl_path(directory) {
            if name.is_empty() || name.starts_with('-') || name.contains(['/', '\\']) {
                return Err("Invalid WSL distribution.".into());
            }
            (Some(name), path)
        } else if cfg!(windows) && directory.starts_with('/') && !directory.starts_with("//") {
            let output = crate::wsl_command()
                .args(["--exec", "printenv", "WSL_DISTRO_NAME"])
                .output()
                .map_err(|e| format!("Could not find the default WSL distribution. {e}"))?;
            let name = text(output.stdout)?;
            if !output.status.success()
                || name.is_empty()
                || name.starts_with('-')
                || name.contains(['/', '\\'])
            {
                return Err("Could not verify the default WSL distribution.".into());
            }
            (Some(name), directory.to_owned())
        } else {
            if !std::path::Path::new(directory).is_absolute() {
                return Err("Choose an absolute project path.".into());
            }
            (None, directory.to_owned())
        };
        Ok(Self { dir, distro })
    }

    pub fn at(&self, dir: String) -> Self {
        Self {
            dir,
            distro: self.distro.clone(),
        }
    }

    pub fn display(&self, path: &str) -> String {
        match &self.distro {
            Some(distro) => {
                format!("\\\\wsl.localhost\\{distro}{}", path.replace('/', "\\"))
            }
            None if cfg!(windows) => path.replace('/', "\\"),
            _ => path.to_owned(),
        }
    }

    fn command(&self, index: Option<&str>) -> Command {
        let mut cmd = if let Some(distro) = &self.distro {
            let mut cmd = crate::wsl_command();
            cmd.args(["--distribution", distro]);
            // WSL can silently land in / when --cd fails. Have Git itself
            // require the requested path before running any operation.
            cmd.args([
                "--cd",
                "/",
                "--exec",
                "env",
                "-u",
                "GIT_DIR",
                "-u",
                "GIT_WORK_TREE",
                "-u",
                "GIT_INDEX_FILE",
                "GIT_TERMINAL_PROMPT=0",
                "GIT_OPTIONAL_LOCKS=0",
                "GIT_NO_LAZY_FETCH=1",
            ]);
            if let Some(file) = index {
                cmd.arg(format!("GIT_INDEX_FILE={file}"));
            }
            cmd.args(["git", "-C", &self.dir]);
            cmd
        } else {
            let mut cmd = crate::hidden_command("git");
            cmd.current_dir(&self.dir)
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_OPTIONAL_LOCKS", "0")
                .env("GIT_NO_LAZY_FETCH", "1")
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .env_remove("GIT_INDEX_FILE");
            if let Some(file) = index {
                cmd.env("GIT_INDEX_FILE", file);
            }
            cmd
        };
        cmd.args([
            "--literal-pathspecs",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "user.name=MADE",
            "-c",
            "user.email=prompts@made.local",
        ]);
        cmd
    }

    pub fn bytes(&self, index: Option<&str>, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
        let mut child = self
            .command(index)
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Could not start Git: {e}"))?;
        // Drain output while writing patches. Warnings about whitespace or
        // line endings can fill the pipe before a large patch has been read.
        let out = std::thread::scope(|scope| {
            let writer = input.map(|bytes| {
                let mut pipe = child.stdin.take().unwrap();
                scope.spawn(move || pipe.write_all(bytes))
            });
            let output = child.wait_with_output()?;
            if let Some(writer) = writer {
                let written = writer
                    .join()
                    .map_err(|_| std::io::Error::other("Git stdin failed"))?;
                if output.status.success() {
                    written?;
                }
            }
            Ok::<_, std::io::Error>(output)
        })
        .map_err(|e| format!("Could not run Git: {e}"))?;
        if !out.status.success() {
            let reason = String::from_utf8_lossy(&out.stderr);
            return Err(if reason.trim().is_empty() {
                format!("Git {} did not succeed.", args[0])
            } else {
                reason.trim().chars().take(900).collect()
            });
        }
        Ok(out.stdout)
    }

    pub fn run(&self, args: &[&str]) -> Result<String> {
        text(self.bytes(None, args, None)?)
    }

    pub fn head(&self) -> Result<String> {
        self.run(&["rev-parse", "--verify", "HEAD"])
            .map_err(|_| "Make an initial Git commit before using checkpoints.".to_owned())
    }

    pub fn branch(&self) -> Result<String> {
        self.run(&["symbolic-ref", "HEAD"])
            .ok()
            .and_then(|s| s.strip_prefix("refs/heads/").map(str::to_owned))
            .ok_or_else(|| "Choose a named branch before using checkpoints.".to_owned())
    }

    pub fn changes(&self, ignored: bool) -> Result<Vec<String>> {
        let mut args = vec![
            "status",
            "--porcelain=v1",
            "--no-renames",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ];
        if ignored {
            args.push("--ignored=matching");
        }
        let rows = self.run(&args)?;
        rows.split_terminator('\0')
            .map(|s| {
                s.get(3..)
                    .map(str::to_owned)
                    .ok_or_else(|| "Unable to read working tree status.".to_owned())
            })
            .collect()
    }

    pub fn files(&self, from: &str, to: &str) -> Result<Vec<String>> {
        Ok(self
            .run(&[
                "diff",
                "--no-ext-diff",
                "--no-renames",
                "--name-only",
                "-z",
                from,
                to,
                "--",
            ])?
            .split_terminator('\0')
            .map(str::to_owned)
            .collect())
    }

    // Enumerate once and pass literal NUL-terminated paths. In particular,
    // never put a pre-existing, untracked .env into a private Git object.
    // A managed branch must also remain clean, so explain any refusal there.
    pub fn stage_changes(&self, index: Option<&str>) -> Result<()> {
        let mut paths = Vec::new();
        for path in self.changes(false)? {
            if sensitive(&path) {
                if index.is_none() {
                    return Err(format!(
                        "Checkpoint paused for {path}. Move or ignore sensitive files before continuing."
                    ));
                }
                continue;
            }
            if path.ends_with('/') {
                return Err(format!(
                    "Review the nested repository at {path} before checkpointing."
                ));
            }
            paths.extend_from_slice(path.as_bytes());
            paths.push(0);
        }
        if !paths.is_empty() {
            self.bytes(
                index,
                &["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
                Some(&paths),
            )?;
        }
        Ok(())
    }

    pub fn patch(&self, from: &str, to: &str, binary: bool) -> Result<Vec<u8>> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--full-index",
        ];
        if binary {
            args.push("--binary");
        }
        args.extend([from, to, "--"]);
        self.bytes(None, &args, None)
    }

    pub fn commit_tree(&self, tree: &str, parents: &[&str], message: &[u8]) -> Result<String> {
        let mut args = vec!["commit-tree", tree];
        for parent in parents {
            args.extend(["-p", parent]);
        }
        text(self.bytes(None, &args, Some(message))?)
    }

    pub fn ensure_clear(&self) -> Result<()> {
        if !self.run(&["ls-files", "-u", "-z"])?.is_empty() {
            return Err("Resolve the current Git conflicts first.".into());
        }
        let git_dir = self.run(&["rev-parse", "--absolute-git-dir"])?;
        let path = self.display(&git_dir);
        for name in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
            "index.lock",
        ] {
            if std::path::Path::new(&path).join(name).exists() {
                return Err("Finish the current Git operation first.".into());
            }
        }
        Ok(())
    }
}

fn text(data: Vec<u8>) -> Result<String> {
    String::from_utf8(data)
        .map(|s| s.trim_end_matches(['\n', '\r']).to_owned())
        .map_err(|_| "This repository contains a path Git cannot represent as UTF-8.".to_owned())
}

// A private index allows us to capture tracked and new non-ignored files
// without consuming or modifying the user's staged changes.
pub(super) struct Index<'a> {
    git: &'a Git,
    path: String,
}

impl<'a> Index<'a> {
    pub fn new(git: &'a Git, base: &str) -> Result<Self> {
        let dir = git.run(&["rev-parse", "--absolute-git-dir"])?;
        let index = Self {
            git,
            path: format!("{dir}/made-{}.index", uuid::Uuid::new_v4()),
        };
        index.run(&["read-tree", base], None)?;
        Ok(index)
    }

    pub fn run(&self, args: &[&str], input: Option<&[u8]>) -> Result<String> {
        text(self.git.bytes(Some(&self.path), args, input)?)
    }

    pub fn tree(&self) -> Result<String> {
        self.run(&["write-tree"], None)
    }

    pub fn snapshot(git: &'a Git) -> Result<String> {
        let index = Self::new(git, "HEAD")?;
        git.stage_changes(Some(&index.path))?;
        index.tree()
    }
}

impl Drop for Index<'_> {
    fn drop(&mut self) {
        // Only this randomly named temporary index is ever removed.
        let _ = std::fs::remove_file(self.git.display(&self.path));
    }
}
