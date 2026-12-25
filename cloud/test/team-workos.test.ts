// The WorkOS calls Team adds: paths, methods, bodies.
import { describe, expect, it } from 'vitest';
import { WorkosClient } from '../src/workos';

function recorder(responses: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const [status, body] = responses.shift() ?? [500, {}];
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status,
    });
  };
  return {
    calls,
    client: new WorkosClient('sk_test_x', 'https://api.workos.test', fetchFn),
  };
}

const body = (init: RequestInit) => JSON.parse(String(init.body)) as unknown;

describe('WorkosClient, team calls', () => {
  it('creates an org without external_id', async () => {
    const { calls, client } = recorder([[201, { id: 'org_1', name: 'Acme' }]]);
    await client.createOrganization({ name: 'Acme' });
    expect(body(calls[0]!.init)).toEqual({ name: 'Acme' });
  });

  it('lists an org’s users', async () => {
    const { calls, client } = recorder([
      [200, { data: [{ id: 'u', email: 'e' }] }],
    ]);
    expect(await client.organizationUsers('org_1')).toEqual([
      { id: 'u', email: 'e' },
    ]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/user_management/users');
    expect(url.searchParams.get('organization_id')).toBe('org_1');
  });

  it('updates a membership’s role with PUT', async () => {
    const { calls, client } = recorder([[200, { id: 'om_1' }]]);
    await client.updateMembership({ membershipId: 'om_1', roleSlug: 'admin' });
    expect(calls[0]!.init.method).toBe('PUT');
    expect(calls[0]!.url).toBe(
      'https://api.workos.test/user_management/organization_memberships/om_1',
    );
    expect(body(calls[0]!.init)).toEqual({ role_slug: 'admin' });
  });

  it('deletes a membership; 404 is done', async () => {
    const { calls, client } = recorder([[404, { code: 'entity_not_found' }]]);
    await client.deleteMembership('om_1');
    expect(calls[0]!.init.method).toBe('DELETE');
  });

  it('creates, lists and revokes invitations', async () => {
    const inv = {
      id: 'invitation_1',
      email: 'a@b',
      state: 'pending',
      expires_at: '2100-01-01T00:00:00Z',
    };
    const { calls, client } = recorder([
      [201, inv],
      [200, { data: [inv] }],
      [200, { ...inv, state: 'revoked' }],
    ]);
    await client.createInvitation({
      email: 'a@b',
      organizationId: 'org_1',
      inviterUserId: 'u',
      roleSlug: 'member',
    });
    expect(calls[0]!.url).toBe(
      'https://api.workos.test/user_management/invitations',
    );
    expect(body(calls[0]!.init)).toEqual({
      email: 'a@b',
      organization_id: 'org_1',
      inviter_user_id: 'u',
      role_slug: 'member',
    });
    expect(await client.invitations('org_1')).toEqual([inv]);
    expect(new URL(calls[1]!.url).searchParams.get('organization_id')).toBe(
      'org_1',
    );
    await client.revokeInvitation('invitation_1');
    expect(calls[2]!.init.method).toBe('POST');
    expect(calls[2]!.url).toBe(
      'https://api.workos.test/user_management/invitations/invitation_1/revoke',
    );
  });
});
