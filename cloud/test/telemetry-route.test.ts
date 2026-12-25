import { describe, expect, it } from 'vitest';
import { routeLabel } from '../src/telemetry/http';

describe('routeLabel for team routes', () => {
  it('keeps the first segment and never an id or a name', () => {
    expect(routeLabel('/v1/team/state')).toBe('/v1/team/state');
    expect(routeLabel('/v1/team/members/user_01ABC')).toBe(
      '/v1/team/members/*',
    );
    expect(routeLabel('/v1/team/skills/deploy-notes')).toBe(
      '/v1/team/skills/*',
    );
    expect(routeLabel('/v1/team/policy/check')).toBe('/v1/team/policy/*');
    expect(routeLabel('/v1/team/whatever/x')).toBe('/v1/team/*');
  });
});
