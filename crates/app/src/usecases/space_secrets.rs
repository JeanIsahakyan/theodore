//! Secrets (docs/spaces.md "Secrets"): `secret_request`, the project's
//! keychain store, and how a value reaches the agent's environment.
//!
//! ```text
//! agent ─▶ secret_request{name, reason} ─▶ Space::question.secret ─▶ masked card
//!                                                                       │
//!   you type it ─▶ answer_space_secret{value, save} ◀───────────────────┘
//!        │  save ──▶ keychain  space.secret:<project>:<NAME>   (+ names index)
//!        │  once ──▶ memory, this space, until Theodore quits
//!        └─▶ the agent gets "stored as $NAME", never the value
//!
//! env: every command of the space and every agent turn after this one
//!      ─▶ $NAME = value      (space_command_env)
//! ```
//!
//! Scopes: a secret belongs to one space, to a project or to everyone
//! (global). A space's environment gets all three, a closer one replacing a
//! farther one of the same name: space > project > global (`space_secret_env`).
//!
//! Delivery: an environment variable. A tool that reads its key from stdin
//! gets it with `printf %s "$NAME" | tool` (a shell builtin: the value is in
//! no argument list a `ps` could show).
//!
//! The value is never in a type that is stored, logged or sent to the model:
//! it goes from [`SpaceSecretAnswer`] to the keychain (or the once map) and
//! to the process environment, and is registered with the redactor so a log
//! line, a report or a command's output that repeats it is masked.

use std::time::Duration;

use theodore_contract::{
    SecretAsk, SecretEntry, SecretScope, SpaceAnswerItem, SpaceQuestionItem, SpaceRemote,
    SpaceSecretAnswer,
};
use theodore_ports::{
    ASK_USER_TIMEOUT_MS, GLOBAL_OWNER, MAX_SECRET_LEN, ProjectSecrets, SpaceToolError,
    invalid_secret_name, space_owner,
};

use crate::core::Core;
use crate::error::{AppError, AppResult};

/// The card's two buttons, and what the agent is told for each.
pub const SAVE_TO_PROJECT: &str = "Save to project";
pub const USE_ONCE: &str = "Use once";

/// The longest reason shown on the card.
const MAX_REASON: usize = 400;

impl Core {
    /// `secret_request`: shows a masked field in the space and waits for the
    /// value. Answers "stored as $NAME", never the value.
    pub async fn space_tool_secret_request(
        &self,
        space: &str,
        run_id: &str,
        name: &str,
        reason: &str,
    ) -> Result<String, SpaceToolError> {
        self.secret_request_within(
            space,
            run_id,
            name,
            reason,
            Duration::from_millis(ASK_USER_TIMEOUT_MS),
        )
        .await
    }

    pub(crate) async fn secret_request_within(
        &self,
        space: &str,
        run_id: &str,
        name: &str,
        reason: &str,
        timeout: Duration,
    ) -> Result<String, SpaceToolError> {
        let bad = |why: String| SpaceToolError::Unavailable(why);
        if let Some(why) = invalid_secret_name(name) {
            return Err(bad(why));
        }
        let reason = reason.trim();
        if reason.is_empty() || reason.chars().count() > MAX_REASON {
            return Err(bad(format!(
                "say in 1 to {MAX_REASON} characters why you need {name}"
            )));
        }
        let row = self
            .space_row(space)
            .await
            .map_err(|e| bad(e.to_string()))?;
        // Already there: nothing to ask.
        if self.once_secret(space, name).is_some()
            || self
                .secret_value(&row.project, space, name)
                .is_some_and(|v| !v.is_empty())
        {
            return Ok(stored_as(name, "already stored"));
        }
        let ask = SecretAsk {
            name: name.to_string(),
            reason: reason.to_string(),
        };
        let items = vec![SpaceQuestionItem {
            question: format!("{name}: {reason}"),
            options: vec![SAVE_TO_PROJECT.into(), USE_ONCE.into()],
            multi: false,
        }];
        let (answers, _) = self
            .wait_for_answers(space, run_id, items, Some(ask), timeout)
            .await?;
        let saved = answers
            .first()
            .is_some_and(|a| a.selected.iter().any(|s| s == SAVE_TO_PROJECT));
        Ok(stored_as(
            name,
            if saved {
                "saved to the project"
            } else {
                "for this space only"
            },
        ))
    }

    /// Your value for the secret card: into the keychain ("Save to
    /// project") or memory ("Use once"), then the agent's wait ends.
    /// Nothing here puts `req.value` in an error, a log or a row.
    pub async fn answer_space_secret(&self, req: SpaceSecretAnswer) -> AppResult<()> {
        if let Some(r) = self.space_remote_of(&req.space).await {
            return self.remote_space_secret(&r, req).await;
        }
        // A card of an ask routed here from a space on another device
        // (not followed): sealed for that device, like a followed one's.
        let routed = self
            .fleet()
            .asks
            .get(&req.question)
            .is_some_and(|(q, _)| q.space == req.space);
        if routed {
            return self
                .fleet_answer_secret(&req.space, &req.question, &req.value, req.save)
                .await;
        }
        self.store_secret_answer(&req.space, &req.question, &req.value, req.save)
            .await
    }

    /// The value for secret card `question` of local `space`: stored as
    /// asked, then the agent's wait ends. From the desktop's own card, or
    /// from another device's sealed `answer_secret` (fleet_host).
    pub(crate) async fn store_secret_answer(
        &self,
        space: &str,
        question: &str,
        value: &str,
        save: bool,
    ) -> AppResult<()> {
        let value = value.trim().to_string();
        if value.is_empty() {
            return Err(AppError::Invalid("the value is empty".into()));
        }
        if value.len() > MAX_SECRET_LEN {
            return Err(AppError::Invalid("the value is too long".into()));
        }
        let name = self
            .pending_secret(space, question)
            .ok_or_else(|| AppError::NotFound("this request is no longer waiting".into()))?;
        let row = self.space_row(space).await?;
        if save {
            self.store_secret(&row.project, &name, &value)?;
        } else {
            theodore_telemetry::redact::register_named_secret(&name, &value);
            self.0
                .once_secrets
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .entry(space.to_string())
                .or_default()
                .insert(name, value);
        }
        self.finish_secret_question(
            space,
            question,
            vec![SpaceAnswerItem {
                selected: vec![(if save { SAVE_TO_PROJECT } else { USE_ONCE }).into()],
                other: None,
            }],
        )
    }

    /// A value for a project secret from another device's composer ("Store
    /// as secret instead", `put_secret`): into the keychain of `space`'s
    /// project, as "Save to project", with no card waiting.
    pub(crate) async fn put_space_secret(
        &self,
        space: &str,
        name: &str,
        value: &str,
    ) -> AppResult<()> {
        let row = self.space_row(space).await?;
        self.set_secret(SecretScope::Project, &row.project, Some(space), name, value)
            .await
    }

    /// The composer's "Store as secret instead" in a space on another
    /// device: the value is sealed for that device's key and stored in its
    /// project's keychain; a space here stores it directly.
    pub async fn put_space_secret_from_composer(
        &self,
        space: &str,
        name: &str,
        value: &str,
    ) -> AppResult<()> {
        if let Some(r) = self.space_remote_of(space).await {
            self.fleet_load_followed().await;
            return self.fleet_put_secret(&r.space, name, value).await;
        }
        self.put_space_secret(space, name, value).await
    }

    /// A mirrored space's secret card, answered here: the value is sealed
    /// for the host's pinned device key and sent as `answer_secret`; the
    /// cloud relays ciphertext. Nothing of it is kept on this device.
    pub(crate) async fn remote_space_secret(
        &self,
        r: &SpaceRemote,
        req: SpaceSecretAnswer,
    ) -> AppResult<()> {
        self.fleet_load_followed().await;
        self.fleet_answer_secret(&r.space, &req.question, &req.value, req.save)
            .await
    }

    /// The owner a scope's secrets are kept under in the vault.
    fn secret_owner(scope: SecretScope, project: &str, space: Option<&str>) -> AppResult<String> {
        Ok(match scope {
            SecretScope::Project => project.to_string(),
            SecretScope::Global => GLOBAL_OWNER.to_string(),
            SecretScope::Space => space_owner(
                space.ok_or_else(|| AppError::Invalid("a space secret needs its space".into()))?,
            ),
        })
    }

    /// Settings: the names of the secrets that apply to `project` (and
    /// `space`, when given) — global, project and space ones. Never a value.
    pub async fn list_secrets(
        &self,
        project: &str,
        space: Option<&str>,
    ) -> AppResult<Vec<SecretEntry>> {
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        let mut out = Vec::new();
        let mut scopes = vec![SecretScope::Global, SecretScope::Project];
        if space.is_some() {
            scopes.push(SecretScope::Space);
        }
        for scope in scopes {
            let owner = Self::secret_owner(scope, project, space)?;
            for name in vault.names(&owner).map_err(secrets_err)? {
                out.push(SecretEntry { name, scope });
            }
        }
        Ok(out)
    }

    /// Settings: adds or replaces a secret of `scope`.
    pub async fn set_secret(
        &self,
        scope: SecretScope,
        project: &str,
        space: Option<&str>,
        name: &str,
        value: &str,
    ) -> AppResult<()> {
        if let Some(why) = invalid_secret_name(name) {
            return Err(AppError::Invalid(why));
        }
        let value = value.trim();
        if value.is_empty() || value.len() > MAX_SECRET_LEN {
            return Err(AppError::Invalid("the value is empty or too long".into()));
        }
        let owner = Self::secret_owner(scope, project, space)?;
        self.store_secret(&owner, name, value)
    }

    /// Settings: deletes a secret of `scope`; the agent's next turns don't
    /// see it.
    pub async fn delete_secret(
        &self,
        scope: SecretScope,
        project: &str,
        space: Option<&str>,
        name: &str,
    ) -> AppResult<()> {
        let owner = Self::secret_owner(scope, project, space)?;
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        if let Ok(Some(old)) = vault.get(&owner, name) {
            theodore_telemetry::redact::forget_secret(&old);
        }
        vault.delete(&owner, name).map_err(secrets_err)
    }

    /// Stores `value` under `owner` (a project's id, a space's or global):
    /// the vault, the masks.
    fn store_secret(&self, owner: &str, name: &str, value: &str) -> AppResult<()> {
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        if let Ok(Some(old)) = vault.get(owner, name)
            && old != value
        {
            theodore_telemetry::redact::forget_secret(&old);
        }
        vault.set(owner, name, value).map_err(secrets_err)?;
        theodore_telemetry::redact::register_named_secret(name, value);
        Ok(())
    }

    /// The value `name` has for a space: its own, else its project's, else
    /// a global one.
    fn secret_value(&self, project: &str, space: &str, name: &str) -> Option<String> {
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        [
            space_owner(space),
            project.to_string(),
            GLOBAL_OWNER.to_string(),
        ]
        .iter()
        .find_map(|owner| vault.get(owner, name).ok().flatten())
    }

    pub(crate) fn project_secret_value(&self, project: &str, name: &str) -> Option<String> {
        ProjectSecrets(self.0.deps.secrets.as_ref())
            .get(project, name)
            .ok()
            .flatten()
    }

    fn once_secret(&self, space: &str, name: &str) -> Option<String> {
        self.0
            .once_secrets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(space)
            .and_then(|m| m.get(name).cloned())
    }

    /// What a space's commands and agent turns get as environment
    /// variables: the global secrets, then the project's, then the space's
    /// own saved ones, then its "Use once" ones — each replacing an earlier
    /// one of the same name (space > project > global). Each value is
    /// registered with the redactor on the way.
    pub(crate) fn space_secret_env(&self, project: &str, space: &str) -> Vec<(String, String)> {
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        let mut env: Vec<(String, String)> = Vec::new();
        for owner in [
            GLOBAL_OWNER.to_string(),
            project.to_string(),
            space_owner(space),
        ] {
            match vault.all(&owner) {
                Ok(v) => {
                    for (k, val) in v {
                        env.retain(|(n, _)| *n != k);
                        env.push((k, val));
                    }
                }
                Err(e) => tracing::warn!(error = %e, "couldn't read the secrets"),
            }
        }
        if let Some(once) = self
            .0
            .once_secrets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(space)
        {
            for (k, v) in once {
                env.retain(|(n, _)| n != k);
                env.push((k.clone(), v.clone()));
            }
        }
        for (k, v) in &env {
            theodore_telemetry::redact::register_named_secret(k, v);
        }
        env
    }
}

fn stored_as(name: &str, how: &str) -> String {
    format!(
        "stored as ${name} ({how}). It is an environment variable of the commands Theodore runs \
         for this space (run_check, start_app) now, and of your own shell from your next turn; \
         use it as ${name}, never ask for the value. A tool that reads its key from stdin: \
         printf %s \"${name}\" | tool. Its value is masked as ••••${name} in what you read."
    )
}

fn secrets_err(e: theodore_ports::SecretsError) -> AppError {
    AppError::Invalid(format!("the keychain refused: {e}"))
}
