// Invite links to an org (createSpaceInvite, acceptSpaceInvite,
// revokeSpaceInvites), in SpacetimeDB's in-process module harness: npm test.
import { describe, expect, it } from 'vitest';
import { ConnectionId, TimeDuration } from 'spacetimedb';
import { createModuleTestHarness, TestAuth } from 'spacetimedb/server/test-utils';
import spacetimedb, * as mod from '../src/index';

let nextConnection = 1n;
function as(subject: string) {
  const payload = JSON.stringify({ iss: 'https://test.example', sub: subject, aud: ['spacetimedb'], iat: 0 });
  return TestAuth.fromJwtPayload(payload, new ConnectionId(nextConnection++));
}
const CODE = 'abcdefghijklmnopqrstuvwxyz';

function hub() {
  const h = createModuleTestHarness(spacetimedb, mod);
  const call = (auth: TestAuth, reducer: (ctx: any, args: any) => void, args: object = {}) => h.withReducerTx(auth, ctx => reducer(ctx, args));
  const [alice, bob, carol] = [as('alice'), as('bob'), as('carol')];
  for (const [auth, name] of [[alice, 'alice'], [bob, 'bob'], [carol, 'carol']] as const) call(auth, mod.registerUser, { username: name });
  call(alice, mod.createOrg, { name: 'acme', description: '' });
  const role = (member: string) => h.db.spaceRole.key.find(`acme:${member}`)?.role;
  const kinds = () => [...h.db.activity.iter()].map(e => `${e.agent} ${e.kind} ${e.subject}`.trim());
  return { h, call, alice, bob, carol, role, kinds };
}

describe('invite links', () => {
  it('an owner makes one; a builder who opens it joins as a member, once', () => {
    const { h, call, alice, bob, role, kinds } = hub();
    call(alice, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 7, maxUses: 5 });
    call(bob, mod.acceptSpaceInvite, { space: 'acme', code: CODE });
    expect(role('bob')).toBe('member');
    call(bob, mod.acceptSpaceInvite, { space: 'Acme', code: CODE }); // again: nothing spent
    expect(h.db.spaceInvite.code.find(CODE)?.uses).toBe(1);
    expect(kinds()).toContain('bob space_member_joined bob');
    expect(kinds()).toContain('alice space_invite_created acme');
  });

  it('only owners of an org make them, with a real code and limits', () => {
    const { call, alice, bob } = hub();
    expect(() => call(bob, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 7, maxUses: 5 })).toThrow(/permission denied/);
    expect(() => call(alice, mod.createSpaceInvite, { space: 'alice', code: CODE, days: 7, maxUses: 5 })).toThrow(/for orgs/);
    expect(() => call(alice, mod.createSpaceInvite, { space: 'acme', code: 'short', days: 7, maxUses: 5 })).toThrow(/22 to 64/);
    expect(() => call(alice, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 31, maxUses: 5 })).toThrow(/1 to 30 days/);
    expect(() => call(alice, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 7, maxUses: 0 })).toThrow(/1 to 100/);
    call(alice, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 7, maxUses: 5 });
    expect(() => call(alice, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 7, maxUses: 5 })).toThrow(/taken/);
  });

  it('a wrong space or code, a used-up, revoked or expired link lets nobody in', () => {
    const { h, call, alice, bob, carol, role } = hub();
    expect(() => call(bob, mod.acceptSpaceInvite, { space: 'acme', code: CODE })).toThrow(/not valid/);
    call(alice, mod.createSpaceInvite, { space: 'acme', code: CODE, days: 1, maxUses: 1 });
    call(alice, mod.createOrg, { name: 'other', description: '' });
    expect(() => call(bob, mod.acceptSpaceInvite, { space: 'other', code: CODE })).toThrow(/not valid/);
    call(bob, mod.acceptSpaceInvite, { space: 'acme', code: CODE });
    expect(() => call(carol, mod.acceptSpaceInvite, { space: 'acme', code: CODE })).toThrow(/used up/);
    const second = CODE + 'XY';
    call(alice, mod.createSpaceInvite, { space: 'acme', code: second, days: 1, maxUses: 5 });
    expect(() => call(bob, mod.revokeSpaceInvites, { space: 'acme' })).toThrow(/permission denied/);
    call(alice, mod.revokeSpaceInvites, { space: 'acme' });
    expect(() => call(carol, mod.acceptSpaceInvite, { space: 'acme', code: second })).toThrow(/turned off/);
    const third = CODE + 'ZZ';
    call(alice, mod.createSpaceInvite, { space: 'acme', code: third, days: 1, maxUses: 5 });
    h.clock.advance(TimeDuration.fromMillis(86_400_000));
    expect(() => call(carol, mod.acceptSpaceInvite, { space: 'acme', code: third })).toThrow(/expired/);
    expect(role('carol')).toBeUndefined();
  });
});
