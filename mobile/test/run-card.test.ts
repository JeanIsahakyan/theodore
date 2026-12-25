import { describe, expect, it } from 'vitest';
import { running } from '../src/ui/agents';
import { computerDetail, modelRow } from '../src/ui/runCard';

const claude = {
  id: 'claude',
  label: 'Claude',
  defaultModel: 'opus',
  models: [
    {
      id: 'opus',
      label: 'Opus 4.1',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    },
  ],
};
const codex = { id: 'codex', label: 'Codex', defaultModel: null, models: [] };

describe('run card', () => {
  it('names the mode on the computer row', () => {
    expect(computerDetail('edit')).toBe('Edit');
  });
  it('shows model, and agent · effort muted', () => {
    const agents = [claude, codex] as never;
    const now = running(agents, { agent: null, model: null, effort: null })!;
    expect(modelRow(now, 2)).toEqual({
      value: 'Opus 4.1',
      detail: 'Claude · High',
    });
    expect(modelRow(now, 1).detail).toBe('High');
  });
});
