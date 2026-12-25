/** A project's settings → Automation: its repo's row (on or off, where
 *  runs go, the computer, the agent and model, the Linear team and Slack
 *  channels) and its schedules. GitHub projects only. */
import { Button, Card, Typography } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { Project } from '../../gen/contract';
import { useRootStore, useUi } from '../../stores/context';
import { projectRepo } from './automation';
import { useAutomationRefresh } from './AutomationIntegrations';
import { AutomationGate, ErrorNote, RowText, Toggle } from './bits';
import { RepoAutomationForm } from './RepoAutomationForm';
import { Schedules } from './Schedules';

export const ProjectAutomation = observer(function ProjectAutomation({
  project,
}: {
  project: Project;
}) {
  const repo = projectRepo(project);
  if (!repo)
    return (
      <span className="text-sm text-muted">
        Automation works on GitHub projects.
      </span>
    );
  return <RepoAutomation repo={repo} />;
});

const RepoAutomation = observer(function RepoAutomation({
  repo,
}: {
  repo: string;
}) {
  const a = useRootStore().automation;
  const ui = useUi();
  useAutomationRefresh(true);
  const row = a.repo(repo);
  return (
    <div className="project-automation flex flex-col gap-6">
      <AutomationGate>
        {a.reposError && (
          <ErrorNote error={a.reposError} onRetry={() => void a.loadRepos()} />
        )}
        {a.repos != null && !row ? (
          <Card
            variant="secondary"
            className="automation-repo-unseen flex flex-row items-center gap-3 p-4"
          >
            <RowText
              title="The Theodore GitHub app can’t see this repo"
              hint="Install it on this repo (or add the repo to an install), then come back."
            />
            <Button
              size="sm"
              onPress={() => ui.go({ name: 'settings', page: 'integrations' })}
            >
              Integrations…
            </Button>
          </Card>
        ) : row ? (
          <section className="flex flex-col gap-2">
            <Typography.Heading level={6}>This repo</Typography.Heading>
            <Card variant="secondary" className="gap-0 p-0">
              <div className="flex items-center gap-3 border-b border-separator px-4 py-3">
                <Toggle
                  label={`Automation on ${row.repo}`}
                  isSelected={row.enabled}
                  isDisabled={a.isBusy(`repo:${row.repo}`)}
                  onChange={(enabled) =>
                    void a.saveRepo({
                      repo: row.repo,
                      enabled,
                      run_on: row.run_on,
                      device_id: row.device_id,
                      agent: row.agent,
                      model: row.model,
                      linear_team: row.linear_team,
                      slack_channels: row.slack_channels,
                    })
                  }
                />
                <RowText
                  title="Automation"
                  hint={
                    row.enabled
                      ? '“@theodore …”, the theodore label, Linear and Slack requests run here.'
                      : 'Off: nothing starts on this repo.'
                  }
                />
              </div>
              <RepoAutomationForm row={row} />
            </Card>
          </section>
        ) : null}
        {a.schedulesError && (
          <ErrorNote
            error={a.schedulesError}
            onRetry={() => void a.loadSchedules()}
          />
        )}
        {row && <Schedules repo={row.repo} />}
      </AutomationGate>
      {a.actionError && <ErrorNote error={a.actionError} />}
    </div>
  );
});
