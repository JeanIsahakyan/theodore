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
//! The value is never in a type that is stored, logged or sent to the model:
//! it goes from [`SpaceSecretAnswer`] to the keychain (or the once map) and
//! to the process environment, and is registered with the redactor so a log
//! line, a report or a command's output that repeats it is masked.

use std::time::Duration;

use theodore_contract::{SecretAsk, SpaceAnswerItem, SpaceQuestionItem, SpaceSecretAnswer};
use theodore_ports::{
    ASK_USER_TIMEOUT_MS, MAX_SECRET_LEN, ProjectSecrets, SpaceToolError, invalid_secret_name,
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
                .project_secret_value(&row.project, name)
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
        if self.space_remote_of(&req.space).await.is_some() {
            return Err(AppError::Invalid(
                "this space runs on another computer: enter the secret there".into(),
            ));
        }
        let value = req.value.trim().to_string();
        if value.is_empty() {
            return Err(AppError::Invalid("the value is empty".into()));
        }
        if value.len() > MAX_SECRET_LEN {
            return Err(AppError::Invalid("the value is too long".into()));
        }
        let name = {
            let pending = self.0.questions.lock().unwrap_or_else(|p| p.into_inner());
            pending
                .get(&req.question)
                .filter(|p| p.space_is(&req.space))
                .and_then(|p| p.secret_name())
                .ok_or_else(|| AppError::NotFound("this request is no longer waiting".into()))?
        };
        let row = self.space_row(&req.space).await?;
        if req.save {
            self.store_project_secret(&row.project, &name, &value)?;
        } else {
            theodore_telemetry::redact::register_secret(&value);
            self.0
                .once_secrets
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .entry(req.space.clone())
                .or_default()
                .insert(name, value);
        }
        self.finish_secret_question(
            &req.space,
            &req.question,
            vec![SpaceAnswerItem {
                selected: vec![(if req.save { SAVE_TO_PROJECT } else { USE_ONCE }).into()],
                other: None,
            }],
        )
    }

    /// The names of a project's saved secrets. Never a value.
    pub async fn list_project_secrets(&self, project: &str) -> AppResult<Vec<String>> {
        ProjectSecrets(self.0.deps.secrets.as_ref())
            .names(project)
            .map_err(secrets_err)
    }

    /// Settings: adds or replaces a project secret.
    pub async fn set_project_secret(
        &self,
        project: &str,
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
        self.store_project_secret(project, name, value)
    }

    /// Settings: deletes a project secret; the agent's next turns don't
    /// see it.
    pub async fn delete_project_secret(&self, project: &str, name: &str) -> AppResult<()> {
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        if let Ok(Some(old)) = vault.get(project, name) {
            theodore_telemetry::redact::forget_secret(&old);
        }
        vault.delete(project, name).map_err(secrets_err)
    }

    fn store_project_secret(&self, project: &str, name: &str, value: &str) -> AppResult<()> {
        let vault = ProjectSecrets(self.0.deps.secrets.as_ref());
        if let Ok(Some(old)) = vault.get(project, name)
            && old != value
        {
            theodore_telemetry::redact::forget_secret(&old);
        }
        vault.set(project, name, value).map_err(secrets_err)?;
        theodore_telemetry::redact::register_secret(value);
        Ok(())
    }

    fn project_secret_value(&self, project: &str, name: &str) -> Option<String> {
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
    /// variables: the project's saved secrets, then this space's "Use once"
    /// ones. Each value is registered with the redactor on the way.
    pub(crate) fn space_secret_env(&self, project: &str, space: &str) -> Vec<(String, String)> {
        let mut env = match ProjectSecrets(self.0.deps.secrets.as_ref()).all(project) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e, "couldn't read the project's secrets");
                Vec::new()
            }
        };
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
        for (_, v) in &env {
            theodore_telemetry::redact::register_secret(v);
        }
        env
    }
}

fn stored_as(name: &str, how: &str) -> String {
    format!(
        "stored as ${name} ({how}). It is an environment variable of the commands Theodore runs \
         for this space (run_check, start_app) now, and of your own shell from your next turn; \
         use it as ${name}, never ask for the value."
    )
}

fn secrets_err(e: theodore_ports::SecretsError) -> AppError {
    AppError::Invalid(format!("the keychain refused: {e}"))
}
