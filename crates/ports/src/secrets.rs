//! Secrets port (plan §9): one keychain item for all Theodore secrets.

#[derive(Debug, thiserror::Error)]
pub enum SecretsError {
    #[error("keychain: {0}")]
    Keychain(String),
    #[error("user denied keychain access")]
    Denied,
}

pub trait Secrets: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError>;
    fn set(&self, key: &str, value: &str) -> Result<(), SecretsError>;
    fn delete(&self, key: &str) -> Result<(), SecretsError>;
}

// ── Secrets (docs/spaces.md "Secrets") ─────────────────────────────────────
//
// The values an agent asked for (`secret_request`), a pasted key Theodore
// took out of a message, or you stored in settings. They live in the same
// keychain item as the rest, under one key per value plus an index of the
// names (so Settings can list names without reading a value). Each belongs
// to an *owner*: a project's id, a space (`~space:<id>`) or everyone
// ([`GLOBAL_OWNER`]):
//
//   `space.secret:<owner>:<NAME>`  the value
//   `space.secrets:<owner>`        JSON array of the names
//
// A project's id is the owner as it always was, so what an earlier version
// stored is still found.

/// The owner of the secrets every space gets, whatever its project.
pub const GLOBAL_OWNER: &str = "~global";

/// The owner of one space's secrets.
pub fn space_owner(space: &str) -> String {
    format!("~space:{space}")
}

/// The longest value taken: far past any API key or PEM key.
pub const MAX_SECRET_LEN: usize = 16 * 1024;

/// Names the shell or the dynamic linker read: never overridden by a secret.
const RESERVED_NAMES: &[&str] = &[
    "PATH", "HOME", "SHELL", "USER", "LOGNAME", "TERM", "PWD", "TMPDIR", "LANG", "IFS",
];
const RESERVED_PREFIXES: &[&str] = &["LD_", "DYLD_", "THEODORE_", "LC_"];

/// Why `name` can't be an environment variable for a secret, `None` when it can:
/// `UPPER_SNAKE`, up to 64 characters, not one the shell or linker use.
pub fn invalid_secret_name(name: &str) -> Option<String> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_uppercase() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
    if !ok {
        return Some(format!(
            "\"{name}\" is not a variable name: use UPPER_SNAKE_CASE, up to 64 characters (e.g. STRIPE_API_KEY)"
        ));
    }
    if RESERVED_NAMES.contains(&name) || RESERVED_PREFIXES.iter().any(|p| name.starts_with(p)) {
        return Some(format!("\"{name}\" is reserved: pick another name"));
    }
    None
}

/// The keychain key of one secret's value.
pub fn project_secret_key(owner: &str, name: &str) -> String {
    format!("space.secret:{owner}:{name}")
}

/// The keychain key of an owner's list of secret names.
pub fn project_secrets_index_key(owner: &str) -> String {
    format!("space.secrets:{owner}")
}

/// One owner's secrets (a project's, a space's or the global ones: the
/// `project` arguments below are that owner) in a [`Secrets`] vault.
pub struct ProjectSecrets<'a>(pub &'a dyn Secrets);

impl ProjectSecrets<'_> {
    /// The names, sorted. Never a value.
    pub fn names(&self, project: &str) -> Result<Vec<String>, SecretsError> {
        let raw = self.0.get(&project_secrets_index_key(project))?;
        let mut names: Vec<String> = raw
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or_default();
        names.sort();
        names.dedup();
        Ok(names)
    }

    pub fn get(&self, project: &str, name: &str) -> Result<Option<String>, SecretsError> {
        self.0.get(&project_secret_key(project, name))
    }

    /// Stores or replaces one value and adds its name to the index.
    pub fn set(&self, project: &str, name: &str, value: &str) -> Result<(), SecretsError> {
        let mut names = self.names(project)?;
        self.0.set(&project_secret_key(project, name), value)?;
        if !names.iter().any(|n| n == name) {
            names.push(name.to_string());
            self.write_index(project, &names)?;
        }
        Ok(())
    }

    pub fn delete(&self, project: &str, name: &str) -> Result<(), SecretsError> {
        let mut names = self.names(project)?;
        self.0.delete(&project_secret_key(project, name))?;
        names.retain(|n| n != name);
        self.write_index(project, &names)
    }

    /// Every `(name, value)` of the project, for its environment.
    pub fn all(&self, project: &str) -> Result<Vec<(String, String)>, SecretsError> {
        let mut out = Vec::new();
        for name in self.names(project)? {
            if let Some(v) = self.get(project, &name)? {
                out.push((name, v));
            }
        }
        Ok(out)
    }

    fn write_index(&self, project: &str, names: &[String]) -> Result<(), SecretsError> {
        let key = project_secrets_index_key(project);
        if names.is_empty() {
            return self.0.delete(&key);
        }
        let json = serde_json::to_string(names).expect("names serialize");
        self.0.set(&key, &json)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Mem(Mutex<HashMap<String, String>>);
    impl Secrets for Mem {
        fn get(&self, k: &str) -> Result<Option<String>, SecretsError> {
            Ok(self.0.lock().unwrap().get(k).cloned())
        }
        fn set(&self, k: &str, v: &str) -> Result<(), SecretsError> {
            self.0.lock().unwrap().insert(k.into(), v.into());
            Ok(())
        }
        fn delete(&self, k: &str) -> Result<(), SecretsError> {
            self.0.lock().unwrap().remove(k);
            Ok(())
        }
    }

    #[test]
    fn names_are_env_variable_names() {
        for ok in ["STRIPE_API_KEY", "A", "_X1", "OPENAI_KEY_2"] {
            assert_eq!(invalid_secret_name(ok), None, "{ok}");
        }
        let long = "A".repeat(65);
        for bad in [
            "",
            "stripe",
            "1KEY",
            "A-B",
            "PATH",
            "DYLD_X",
            "THEODORE_TOKEN",
            &long,
        ] {
            assert!(invalid_secret_name(bad).is_some(), "{bad}");
        }
    }

    #[test]
    fn names_index_never_holds_values_and_follows_set_and_delete() {
        let mem = Mem::default();
        let s = ProjectSecrets(&mem);
        s.set("github:a/b", "TOKEN_B", "vb").unwrap();
        s.set("github:a/b", "TOKEN_A", "va").unwrap();
        s.set("github:a/b", "TOKEN_A", "va2").unwrap();
        s.set("github:c/d", "OTHER", "vo").unwrap();
        assert_eq!(s.names("github:a/b").unwrap(), ["TOKEN_A", "TOKEN_B"]);
        assert_eq!(
            s.get("github:a/b", "TOKEN_A").unwrap().as_deref(),
            Some("va2")
        );
        let index = mem
            .get(&project_secrets_index_key("github:a/b"))
            .unwrap()
            .unwrap();
        assert!(!index.contains("va") && !index.contains("vb"));
        s.delete("github:a/b", "TOKEN_A").unwrap();
        s.delete("github:a/b", "TOKEN_B").unwrap();
        assert!(s.names("github:a/b").unwrap().is_empty());
        assert_eq!(s.names("github:c/d").unwrap(), ["OTHER"]);
    }

    #[test]
    fn space_and_global_owners_never_meet_a_projects() {
        let mem = Mem::default();
        let s = ProjectSecrets(&mem);
        s.set("github:a/b", "KEY_A", "project-value").unwrap();
        s.set(GLOBAL_OWNER, "KEY_A", "global-value").unwrap();
        s.set(&space_owner("sp1"), "KEY_A", "space-value").unwrap();
        assert_eq!(
            s.get("github:a/b", "KEY_A").unwrap().as_deref(),
            Some("project-value")
        );
        assert_eq!(
            s.get(GLOBAL_OWNER, "KEY_A").unwrap().as_deref(),
            Some("global-value")
        );
        assert_eq!(
            s.get(&space_owner("sp1"), "KEY_A").unwrap().as_deref(),
            Some("space-value")
        );
        assert_eq!(s.names(&space_owner("sp2")).unwrap(), Vec::<String>::new());
        s.delete(GLOBAL_OWNER, "KEY_A").unwrap();
        assert_eq!(s.names("github:a/b").unwrap(), ["KEY_A"]);
    }
}
