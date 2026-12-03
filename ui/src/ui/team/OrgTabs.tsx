/** Settings → Organization → Repos, Skills and Config. */
import { useEffect, useRef, useState } from 'react';
import { Plus, TriangleExclamation } from '@gravity-ui/icons';
import {
  Button,
  Card,
  Input,
  Label,
  TextField,
  Typography,
} from '@heroui/react';
import { observer } from 'mobx-react-lite';
import type { TeamConfigCheck, TeamSkill, TeamState } from '../../gen/contract';
import { api } from '../../core/api';
import { useRootStore } from '../../stores/context';
import { Btn } from '../bits';
import { newlineEdit, tabEdit, type Edit } from '../project/configFile';
import {
  SKILL_MAX_BYTES,
  SKILL_NAME_RE,
  normalizeRepo,
  skillBytes,
  teamErrorText,
} from './team';

const CHECK_DELAY_MS = 300;

/** A save that answers with the new view, its failure said in place. */
function useSave() {
  const store = useRootStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (
    job: () => Promise<Parameters<typeof store.team.setView>[0]>,
  ): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      store.team.setView(await job());
      return true;
    } catch (e) {
      setError(teamErrorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, save };
}

export const ReposTab = observer(function ReposTab({
  state,
  editable,
}: {
  state: TeamState;
  editable: boolean;
}) {
  const repos = state.repos ?? [];
  const [text, setText] = useState('');
  const { busy, error, save } = useSave();
  const parsed = normalizeRepo(text);
  const add = () => {
    if (!parsed || repos.includes(parsed)) return;
    void save(() => api.teamSetRepos([...repos, parsed])).then(
      (ok) => ok && setText(''),
    );
  };
  return (
    <section className="flex flex-col gap-2">
      <Typography.Heading level={6}>Shared repos</Typography.Heading>
      <Card variant="secondary" className="org-repos gap-0 p-0">
        {repos.map((r) => (
          <div
            key={r}
            className="flex items-center gap-3 border-b border-separator px-4 py-2.5"
          >
            <span className="min-w-0 flex-1 truncate font-mono text-xs">
              {r}
            </span>
            {editable && (
              <Button
                size="sm"
                variant="ghost"
                className="text-danger"
                isDisabled={busy}
                onPress={() =>
                  void save(() =>
                    api.teamSetRepos(repos.filter((x) => x !== r)),
                  )
                }
              >
                Remove
              </Button>
            )}
          </div>
        ))}
        {repos.length === 0 && (
          <span className="border-b border-separator px-4 py-2.5 text-sm text-muted">
            No repos shared yet.
          </span>
        )}
        {editable && (
          <div className="flex items-center gap-2 px-4 py-3">
            <TextField
              value={text}
              onChange={setText}
              onKeyDown={(e) => e.key === 'Enter' && add()}
              className="flex-1"
            >
              <Label className="sr-only">Repo to share</Label>
              <Input
                placeholder="github:owner/name"
                className="font-mono text-xs"
              />
            </TextField>
            <Btn
              tone="primary"
              icon={<Plus className="size-4" />}
              isDisabled={!parsed || repos.includes(parsed)}
              isPending={busy}
              onPress={add}
            >
              Add
            </Btn>
          </div>
        )}
      </Card>
      <span className="text-xs text-muted">
        Their open PRs show in every member's inbox under Team, read with each
        member's own GitHub sign-in.
      </span>
      {error && <span className="text-xs text-danger">{error}</span>}
    </section>
  );
});

const NEW = '__new';

export const SkillsTab = observer(function SkillsTab({
  state,
  editable,
}: {
  state: TeamState;
  editable: boolean;
}) {
  const skills = state.skills ?? [];
  const [sel, setSel] = useState<string | null>(skills[0]?.name ?? null);
  const current: TeamSkill | null =
    sel === NEW ? null : (skills.find((s) => s.name === sel) ?? null);
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Typography.Heading level={6} className="flex-1">
          Org skills
        </Typography.Heading>
        {editable && (
          <Btn
            tone="tertiary"
            icon={<Plus className="size-4" />}
            onPress={() => setSel(NEW)}
          >
            New skill
          </Btn>
        )}
      </div>
      <Card variant="secondary" className="org-skills gap-0 p-0">
        {skills.map((s) => (
          <button
            type="button"
            key={s.name}
            className={`flex flex-col items-start gap-0.5 border-b border-separator px-4 py-2.5 text-left last:border-b-0 ${sel === s.name ? 'bg-default' : ''}`}
            onClick={() => setSel(s.name)}
          >
            <span className="font-mono text-sm">/org:{s.name}</span>
            {s.description && (
              <span className="text-xs text-muted">{s.description}</span>
            )}
          </button>
        ))}
        {skills.length === 0 && (
          <span className="px-4 py-2.5 text-sm text-muted">
            No org skills yet.
          </span>
        )}
      </Card>
      <span className="text-xs text-muted">
        Every member's agents get these as <code>org:&lt;name&gt;</code>.
      </span>
      {(current || sel === NEW) && (
        <SkillEditor
          key={sel ?? ''}
          skill={current}
          editable={editable}
          onDone={(name) => setSel(name)}
        />
      )}
    </section>
  );
});

function SkillEditor({
  skill,
  editable,
  onDone,
}: {
  skill: TeamSkill | null;
  editable: boolean;
  onDone: (name: string | null) => void;
}) {
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [body, setBody] = useState(skill?.body ?? '');
  const { busy, error, save } = useSave();
  const bytes = skillBytes(body);
  const nameOk = SKILL_NAME_RE.test(name);
  const tooBig = bytes > SKILL_MAX_BYTES;
  return (
    <Card variant="secondary" className="flex flex-col gap-3 p-4">
      <div className="flex gap-2">
        <TextField
          value={name}
          onChange={setName}
          isReadOnly={!editable || skill != null}
          className="w-56"
        >
          <Label className="text-xs text-muted">Name</Label>
          <Input placeholder="review-checklist" className="font-mono text-xs" />
        </TextField>
        <TextField
          value={description}
          onChange={setDescription}
          isReadOnly={!editable}
          className="flex-1"
        >
          <Label className="text-xs text-muted">Description</Label>
          <Input placeholder="When an agent should reach for it" />
        </TextField>
      </div>
      <textarea
        aria-label="Skill markdown"
        spellCheck={false}
        readOnly={!editable}
        className="min-h-[220px] w-full resize-y rounded-lg border border-separator bg-surface p-3 font-mono text-xs leading-5 outline-none focus:border-accent"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      <div className="flex items-center gap-2">
        <span
          className={`flex-1 text-xs ${tooBig || (name && !nameOk) ? 'text-danger' : 'text-muted'}`}
        >
          {name && !nameOk
            ? 'Name: lowercase letters, digits and dashes, at most 64.'
            : `${Math.ceil(bytes / 1024)} of 32 KiB`}
        </span>
        {editable && skill && (
          <Button
            size="sm"
            variant="ghost"
            className="text-danger"
            isDisabled={busy}
            onPress={() =>
              void save(() => api.teamDeleteSkill(skill.name)).then(
                (ok) => ok && onDone(null),
              )
            }
          >
            Delete
          </Button>
        )}
        {editable && (
          <Btn
            tone="primary"
            isDisabled={!nameOk || tooBig || !body.trim()}
            isPending={busy}
            onPress={() =>
              void save(() =>
                api.teamPutSkill({ name, description, body }),
              ).then((ok) => ok && onDone(name))
            }
          >
            Save
          </Btn>
        )}
      </div>
      {error && <span className="text-xs text-danger">{error}</span>}
    </Card>
  );
}

export const ConfigTab = observer(function ConfigTab({
  state,
  editable,
}: {
  state: TeamState;
  editable: boolean;
}) {
  const saved = state.config_yaml ?? '';
  const [text, setText] = useState(saved);
  const [check, setCheck] = useState<TeamConfigCheck | null>(null);
  const { busy, error, save } = useSave();
  const area = useRef<HTMLTextAreaElement>(null);
  // Another admin saved it: shown, unless you are editing.
  const [base, setBase] = useState(saved);
  useEffect(() => {
    if (saved !== base) {
      if (text === base) setText(saved);
      setBase(saved);
    }
  }, [saved, base, text]);
  useEffect(() => {
    if (!text.trim()) {
      setCheck(null);
      return;
    }
    let on = true;
    const t = setTimeout(() => {
      api
        .teamCheckConfig(text)
        .then((c) => on && setCheck(c))
        .catch(() => {});
    }, CHECK_DELAY_MS);
    return () => {
      on = false;
      clearTimeout(t);
    };
  }, [text]);
  const apply = (edit: Edit) => {
    setText(edit.text);
    requestAnimationFrame(() =>
      area.current?.setSelectionRange(edit.start, edit.end),
    );
  };
  const warnings = check?.warnings ?? [];
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Typography.Heading level={6} className="flex-1">
          Org config
        </Typography.Heading>
        {editable && (
          <>
            <Button
              size="sm"
              variant="ghost"
              isDisabled={busy || state.config_yaml == null}
              onPress={() => void save(() => api.teamSetConfig(null))}
            >
              Clear
            </Button>
            <Btn
              tone="primary"
              className="org-config-save"
              isDisabled={text === saved || !text.trim()}
              isPending={busy}
              onPress={() => void save(() => api.teamSetConfig(text))}
            >
              Save
            </Btn>
          </>
        )}
      </div>
      <span className="text-xs text-muted">
        The lowest layer of every member's config: their global, repo and local
        files win, key by key. Its commands ask each member before they run.
      </span>
      <textarea
        ref={area}
        aria-label="Org config YAML"
        spellCheck={false}
        readOnly={!editable}
        placeholder={editable ? 'spaces:\n  setup: pnpm install' : ''}
        className="config-text min-h-[320px] w-full resize-y rounded-lg border border-separator bg-surface p-3 font-mono text-xs leading-5 outline-none focus:border-accent"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (!editable) return;
          const el = e.currentTarget;
          if (e.key === 'Tab') {
            e.preventDefault();
            apply(
              tabEdit(el.value, el.selectionStart, el.selectionEnd, e.shiftKey),
            );
          } else if (
            e.key === 'Enter' &&
            !e.shiftKey &&
            !e.metaKey &&
            !e.ctrlKey
          ) {
            e.preventDefault();
            apply(newlineEdit(el.value, el.selectionStart, el.selectionEnd));
          }
        }}
      />
      {warnings.length > 0 ? (
        <ul className="config-problems flex flex-col gap-1">
          {warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-2 text-xs text-warning">
              <TriangleExclamation className="mt-0.5 size-3.5 shrink-0" />
              {w}
            </li>
          ))}
        </ul>
      ) : (
        check && <span className="text-xs text-success">No problems.</span>
      )}
      {check && check.commands.length > 0 && (
        <span className="text-xs text-muted">
          Asked before running:{' '}
          <span className="font-mono">{check.commands.join(', ')}</span>
        </span>
      )}
      {error && <span className="text-xs text-danger">{error}</span>}
    </section>
  );
});
