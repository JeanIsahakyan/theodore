//! Orchestrates `diff`/`show`: runs the right `git` invocations, then hands
//! the raw text to the pure parser in `parse.rs`.

use std::collections::HashMap;
use std::path::Path;

use theodore_domain::{FileDiff, FileFlag, Revision, Sha};
use theodore_ports::{DiffOptions, GitError, GitPort, GitResult};

use crate::GitCli;
use crate::generated::GitAttributes;
use crate::parse::{self, ParsedFile};
use crate::process::GitProc;

impl GitCli {
    pub(crate) async fn diff_op(
        &self,
        repo: &Path,
        base: &Sha,
        head: &Sha,
        opts: &DiffOptions,
    ) -> GitResult<Revision> {
        let askpass = self.ensure_askpass()?;
        let range = format!("{}...{}", base.as_str(), head.as_str());
        let files = self
            .diff_files(repo, &askpass, (base, head), &[&range], opts)
            .await?;
        Ok(Revision {
            base: base.clone(),
            head: head.clone(),
            files,
        })
    }

    pub(crate) async fn diff_file_op(
        &self,
        repo: &Path,
        from: &Sha,
        to: &Sha,
        path: &str,
        opts: &DiffOptions,
    ) -> GitResult<Option<FileDiff>> {
        let askpass = self.ensure_askpass()?;
        // `literal`: a path is a path, `*` and `:` in it are no pattern.
        let pathspec = format!(":(literal){path}");
        let revs = [from.as_str(), to.as_str(), "--", pathspec.as_str()];
        let files = self
            .diff_files(repo, &askpass, (from, to), &revs, opts)
            .await?;
        Ok(files.into_iter().next())
    }

    /// `git diff <revs>` parsed into files. `base` and `head` are the commits
    /// `revs` names; `head`'s `.gitattributes` applies.
    async fn diff_files(
        &self,
        repo: &Path,
        askpass: &Path,
        (base, head): (&Sha, &Sha),
        revs: &[&str],
        opts: &DiffOptions,
    ) -> GitResult<Vec<FileDiff>> {
        let context_flag = format!("-U{}", opts.context);

        let mut common: Vec<&str> = vec!["diff", "--no-color", "--no-ext-diff"];
        if opts.find_renames {
            common.push("--find-renames");
            common.push("--find-copies-harder");
        }
        if opts.ignore_whitespace {
            common.push("--ignore-all-space");
        }

        let mut numstat_args = common.clone();
        numstat_args.push("--numstat");
        numstat_args.push("-z");
        numstat_args.extend_from_slice(revs);
        let numstat_bytes = match (GitProc {
            cwd: repo,
            askpass,
            args: &numstat_args,
            token: None,
            stdin: None,
        })
        .run()
        .await
        {
            Ok(bytes) => bytes,
            Err(e @ GitError::Command { .. }) => {
                // A stale sha (a last-seen head force-pushed away) is "commit
                // not found", which callers fall back from; anything else
                // stays git's own failure.
                for sha in [base, head] {
                    if !self.has_commit(repo, sha).await.unwrap_or(true) {
                        return Err(GitError::MissingCommit(sha.as_str().to_string()));
                    }
                }
                return Err(e);
            }
            Err(e) => return Err(e),
        };
        let numstat = parse::parse_numstat(&numstat_bytes);

        let mut full_args = common;
        full_args.push(&context_flag);
        full_args.extend_from_slice(revs);
        let full_text = GitProc {
            cwd: repo,
            askpass,
            args: &full_args,
            token: None,
            stdin: None,
        }
        .run_text()
        .await?;

        let attrs_bytes = self
            .show_op(repo, head, ".gitattributes")
            .await
            .unwrap_or(None);
        let attrs_text = attrs_bytes
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let attrs = GitAttributes::parse(&attrs_text);

        let mut parsed =
            parse::parse_unified_diff(&full_text, &numstat, &attrs, opts.max_file_lines);
        self.resolve_binary_sizes(repo, askpass, &mut parsed)
            .await?;

        let mut files: Vec<_> = parsed.into_iter().map(|p| p.file).collect();
        theodore_domain::interdiff::dedupe_hunk_ids(&mut files);
        Ok(files)
    }

    pub(crate) async fn numstat_op(
        &self,
        repo: &Path,
        from: &Sha,
        to: &Sha,
    ) -> GitResult<Vec<theodore_ports::FileStat>> {
        let askpass = self.ensure_askpass()?;
        let args = [
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--find-renames",
            "--numstat",
            "-z",
            from.as_str(),
            to.as_str(),
        ];
        let bytes = GitProc {
            cwd: repo,
            askpass: &askpass,
            args: &args,
            token: None,
            stdin: None,
        }
        .run()
        .await?;
        Ok(parse::parse_numstat(&bytes)
            .into_iter()
            .map(|n| theodore_ports::FileStat {
                path: n.path,
                additions: n.additions.unwrap_or(0),
                deletions: n.deletions.unwrap_or(0),
            })
            .collect())
    }

    pub(crate) async fn show_op(
        &self,
        repo: &Path,
        rev: &Sha,
        path: &str,
    ) -> GitResult<Option<Vec<u8>>> {
        let askpass = self.ensure_askpass()?;
        let spec = format!("{}:{}", rev.as_str(), path);
        let args = ["show", spec.as_str()];
        let result = GitProc {
            cwd: repo,
            askpass: &askpass,
            args: &args,
            token: None,
            stdin: None,
        }
        .run()
        .await;
        match result {
            Ok(bytes) => Ok(Some(bytes)),
            Err(GitError::Command { stderr, .. }) if looks_missing(&stderr) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// `ls-tree --name-only` of one directory, names relative to it.
    pub(crate) async fn list_dir_op(
        &self,
        repo: &Path,
        rev: &Sha,
        dir: &str,
    ) -> GitResult<Vec<String>> {
        let askpass = self.ensure_askpass()?;
        let dir = format!("{}/", dir.trim_end_matches('/'));
        let args = ["ls-tree", "--name-only", rev.as_str(), "--", dir.as_str()];
        let out = GitProc {
            cwd: repo,
            askpass: &askpass,
            args: &args,
            token: None,
            stdin: None,
        }
        .run()
        .await?;
        let out = String::from_utf8_lossy(&out);
        Ok(out
            .lines()
            .filter_map(|l| l.strip_prefix(dir.as_str()))
            .map(str::to_string)
            .collect())
    }

    pub(crate) async fn blob_size_op(
        &self,
        repo: &Path,
        rev: &Sha,
        path: &str,
    ) -> GitResult<Option<u64>> {
        let askpass = self.ensure_askpass()?;
        let stdin = format!("{}:{path}\n", rev.as_str());
        let out = GitProc {
            cwd: repo,
            askpass: &askpass,
            args: &["cat-file", "--batch-check"],
            token: None,
            stdin: Some(stdin.as_bytes()),
        }
        .run_text()
        .await?;
        Ok(parse_batch_check(out.lines().next().unwrap_or_default()))
    }

    pub(crate) async fn blob_head_op(
        &self,
        repo: &Path,
        rev: &Sha,
        path: &str,
        max: usize,
    ) -> GitResult<Vec<u8>> {
        let askpass = self.ensure_askpass()?;
        let spec = format!("{}:{path}", rev.as_str());
        GitProc {
            cwd: repo,
            askpass: &askpass,
            args: &["cat-file", "blob", &spec],
            token: None,
            stdin: None,
        }
        .run_head(max)
        .await
    }

    /// Unified-diff text carries no byte sizes for binary files; batch-resolve
    /// them from the blob shas on each file's `index` line.
    async fn resolve_binary_sizes(
        &self,
        repo: &Path,
        askpass: &Path,
        parsed: &mut [ParsedFile],
    ) -> GitResult<()> {
        let mut shas: Vec<String> = Vec::new();
        for p in parsed.iter() {
            if !p
                .file
                .flags
                .iter()
                .any(|f| matches!(f, FileFlag::Binary { .. }))
            {
                continue;
            }
            for sha in [&p.old_sha, &p.new_sha].into_iter().flatten() {
                if !is_zero_sha(sha) {
                    shas.push(sha.clone());
                }
            }
        }
        if shas.is_empty() {
            return Ok(());
        }

        let stdin_data = (shas.join("\n") + "\n").into_bytes();
        let args = ["cat-file", "--batch-check=%(objectsize)"];
        let out = GitProc {
            cwd: repo,
            askpass,
            args: &args,
            token: None,
            stdin: Some(stdin_data.as_slice()),
        }
        .run_text()
        .await?;

        let mut sizes: HashMap<&str, u64> = HashMap::new();
        for (sha, line) in shas.iter().zip(out.lines()) {
            if let Ok(n) = line.trim().parse::<u64>() {
                sizes.insert(sha.as_str(), n);
            }
        }

        for p in parsed.iter_mut() {
            let old_sha = p.old_sha.clone();
            let new_sha = p.new_sha.clone();
            if let Some(FileFlag::Binary { old_size, new_size }) = p
                .file
                .flags
                .iter_mut()
                .find(|f| matches!(f, FileFlag::Binary { .. }))
            {
                if let Some(s) = old_sha.as_deref().filter(|s| !is_zero_sha(s)) {
                    *old_size = sizes.get(s).copied();
                }
                if let Some(s) = new_sha.as_deref().filter(|s| !is_zero_sha(s)) {
                    *new_size = sizes.get(s).copied();
                }
            }
        }
        Ok(())
    }
}

/// `<sha> blob <size>` from `cat-file --batch-check`; `None` for `<name>
/// missing` and for anything that isn't a file.
fn parse_batch_check(line: &str) -> Option<u64> {
    let mut fields = line.rsplit(' ');
    let size = fields.next()?.parse().ok()?;
    (fields.next()? == "blob").then_some(size)
}

fn is_zero_sha(sha: &str) -> bool {
    !sha.is_empty() && sha.chars().all(|c| c == '0')
}

fn looks_missing(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    s.contains("does not exist")
        || s.contains("exists on disk, but not in")
        || s.contains("bad revision")
        || s.contains("invalid object name")
        || s.contains("unknown revision")
}
