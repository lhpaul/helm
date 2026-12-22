import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ world: null as unknown }));
vi.mock('./index.js', () => {
  const world = () => state.world as ReviewWorld;
  return {
    getItemStore: vi.fn(async () => world().itemStore),
    getJobStore: vi.fn(async () => world().jobStore),
    getProductRegistry: vi.fn(async () => world().products),
    getIssueTrackerAdapter: vi.fn(),
  };
});

import {
  createReviewWorld,
  HELM_LOGIN,
  passResult,
  sha,
  type ReviewWorld,
} from '../test-support/review-item-harness.js';

let world: ReviewWorld;

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  world = await createReviewWorld();
  state.world = world;
  world.github.permissions.set('triager', 'read').set('second', 'admin');
});

afterEach(async () => {
  await world.cleanup();
  vi.restoreAllMocks();
});

const grant = async () => (await world.item())?.review.grant ?? null;
const labelRemovals = () =>
  world.github.base.calls.filter((call) => call === 'removeLabel:helm:review').length;

describe('label grants', () => {
  it.each(['write', 'maintain', 'admin'])('accepts %s permission', async (permission) => {
    world.github.permissions.set('writer', permission);
    world.github.addLabel('writer');
    expect(await world.labeled()).toMatchObject({ status: 'ok' });
    await world.idle();
    expect(world.passes).toHaveLength(1);
  });

  it('refuses a triage-only user: one comment, label removed, no item', async () => {
    world.github.addLabel('triager');
    expect(await world.labeled('triager')).toEqual({
      status: 'refused',
      reason: 'no_write_permission',
    });
    expect(world.github.pull.labels).toEqual([]);
    expect(world.github.refusals()).toHaveLength(1);
    expect(await world.item()).toBeNull();
    expect(world.passes).toHaveLength(0);
  });

  it('fails closed when the permission lookup fails', async () => {
    world.github.failing.add('permission');
    world.github.addLabel('writer');
    expect(await world.labeled()).toMatchObject({ status: 'refused' });
    expect(labelRemovals()).toBe(1);
    expect(world.passes).toHaveLength(0);
  });

  it('never credits a triage re-add to the authorized event delivered last', async () => {
    world.github.addLabel('writer');
    world.github.removeLabel('triager');
    world.github.addLabel('triager');
    await world.labeled('writer');
    await world.labeled('triager');
    await world.idle();
    expect(await world.item()).toBeNull();
    expect(world.passes).toHaveLength(0);
    expect(world.github.permissionReads).not.toContain('writer');
    expect(world.github.refusals()).toHaveLength(1);
  });

  it('gives one grant and one pass to a same-user re-add with a delayed older event', async () => {
    world.github.addLabel('writer');
    world.github.removeLabel('writer');
    const latest = world.github.addLabel('writer');
    await world.labeled();
    await world.idle();
    await world.labeled();
    await world.idle();
    expect(await grant()).toMatchObject({ eventId: latest });
    expect(world.passes).toHaveLength(1);
  });

  it('credits the latest of two authorized users', async () => {
    world.github.addLabel('writer');
    world.github.removeLabel('second');
    const latest = world.github.addLabel('second');
    await world.labeled('second');
    await world.labeled('writer');
    await world.idle();
    expect(await grant()).toMatchObject({ login: 'second', eventId: latest });
    expect(world.passes).toHaveLength(1);
  });

  it('keeps a newer grant when an older removal arrives late', async () => {
    world.github.addLabel('writer');
    await world.labeled();
    await world.idle();
    world.github.removeLabel('writer');
    const latest = world.github.addLabel('writer');
    const release = world.hold();
    await world.labeled();
    await world.running(2);
    world.github.push(sha('b'));
    await world.handle({ kind: 'push' });
    await world.handle({ kind: 'unlabeled' });
    expect(await grant()).toMatchObject({ eventId: latest });
    expect((await world.item())!.review.queued).not.toBeNull();
    release();
    await world.idle();
    expect(world.passes).toHaveLength(3);
    expect(world.github.ready()).toBe(true);
  });

  it.each([
    ['the removal and the re-add', 1],
    ['the re-add', 2],
  ])('grants nothing while the events API does not show %s', async (_name, visible) => {
    world.github.addLabel('writer');
    world.github.advance(60);
    world.github.removeLabel('triager');
    world.github.addLabel('triager');
    world.github.visibleEvents = visible;
    expect(await world.labeled('triager')).toMatchObject({ status: 'unavailable' });
    expect(await world.item()).toBeNull();
    expect(world.passes).toHaveLength(0);

    world.github.visibleEvents = Infinity;
    expect(await world.labeled('triager')).toMatchObject({ reason: 'no_write_permission' });
  });

  it('drops the grant when the application was replaced and only cleanup runs', async () => {
    world.github.addLabel('writer');
    await world.labeled();
    await world.idle();
    world.github.removeLabel('triager');
    world.github.addLabel('triager');
    world.github.push(sha('b'));
    await world.handle({ kind: 'push' });
    await world.idle();
    expect(await grant()).toBeNull();
    expect(world.passes).toHaveLength(1);
    expect(world.github.ready()).toBe(false);
  });
});

describe('revalidation', () => {
  it.each(['revoked', 'failed lookup'])('runs no pass after a %s', async (how) => {
    world.github.addLabel('writer');
    await world.labeled();
    await world.idle();
    if (how === 'revoked') world.github.permissions.set('writer', 'read');
    else world.github.failing.add('permission');
    world.github.push(sha('b'));
    await world.handle({ kind: 'push' });
    await world.idle();
    await world.handle({ kind: 'sweep' });
    expect(world.passes).toHaveLength(1);
    expect(await grant()).toBeNull();
    expect(labelRemovals()).toBe(1);
    expect(world.github.refusals()).toHaveLength(1);
    expect(world.github.ready()).toBe(false);
  });

  it('does not approve when the permission was revoked during the pass', async () => {
    world.next(async (input) => {
      world.github.permissions.set('writer', 'read');
      return passResult(input);
    });
    world.github.addLabel('writer');
    await world.labeled();
    await world.idle();
    expect(world.github.ready()).toBe(false);
    expect(await grant()).toBeNull();
    expect(labelRemovals()).toBe(1);
    expect(world.github.refusals()).toHaveLength(1);
  });
});

describe('completion', () => {
  it('does not approve when the label was re-added by someone else and no event arrived', async () => {
    world.next(async (input) => {
      world.github.removeLabel('triager');
      world.github.addLabel('triager');
      return passResult(input);
    });
    world.github.addLabel('writer');
    await world.labeled();
    await world.idle();
    expect(world.passes).toHaveLength(1);
    expect(await grant()).toBeNull();
    expect(world.github.base.calls.filter((call) => call.startsWith('addLabel'))).toEqual([]);
  });
});

describe('API grants', () => {
  it("never binds to another account's application", async () => {
    // Someone labels first: Helm's own call then changes nothing.
    vi.spyOn(world.github.client, 'addLabel').mockImplementation(async () => {
      world.github.addLabel('triager');
    });
    expect(await world.handle({ kind: 'api' })).toMatchObject({
      reason: 'label_application_ambiguous',
    });
    expect(world.passes).toHaveLength(0);
  });

  it('grants nothing to its own echo after an ambiguous call', async () => {
    world.github.permissions.set(HELM_LOGIN, 'admin');
    world.github.afterHelmLabels = () => {
      world.github.removeLabel(HELM_LOGIN);
      world.github.addLabel(HELM_LOGIN);
    };
    await world.handle({ kind: 'api' });
    await world.labeled(HELM_LOGIN);
    expect(await world.item()).toBeNull();
    // The second event has no marker left: it is a normal request.
    await world.labeled(HELM_LOGIN);
    await world.idle();
    expect(await grant()).toMatchObject({ source: 'label', login: HELM_LOGIN });
  });

  it('labels first, binds to its own application and consumes the echo', async () => {
    const result = await world.handle({ kind: 'api' });
    expect(result).toMatchObject({ status: 'ok', activeHead: sha('a') });
    await world.labeled(HELM_LOGIN);
    await world.idle();
    const eventId = world.github.events[0]!.eventId;
    expect(await grant()).toMatchObject({ source: 'operator', eventId });
    expect((await world.item())!.history[0]!.triggeredBy).toBe('api:reviews');
    expect(world.passes).toHaveLength(1);
    expect(world.github.permissionReads).toEqual([]);
    expect(world.github.ready()).toBe(true);
  });

  it('binds to the observed application when the label is present', async () => {
    const eventId = world.github.addLabel('triager');
    await world.handle({ kind: 'api' });
    await world.idle();
    expect(await grant()).toMatchObject({ source: 'operator', eventId });
    expect(world.github.base.calls).not.toContain('addLabel:helm:review');
  });

  it.each(['triager', HELM_LOGIN])(
    'fails closed when %s re-adds the label during the call',
    async (login) => {
      world.github.afterHelmLabels = () => {
        world.github.removeLabel(login);
        world.github.addLabel(login);
      };
      expect(await world.handle({ kind: 'api' })).toEqual({
        status: 'refused',
        reason: 'label_application_ambiguous',
      });
      await world.idle();
      expect(await world.item()).toBeNull();
      expect(world.passes).toHaveLength(0);
    },
  );

  it('is invalid after a triage-only user re-adds the label', async () => {
    await world.handle({ kind: 'api' });
    await world.idle();
    world.github.removeLabel('triager');
    world.github.addLabel('triager');
    await world.labeled('triager');
    await world.idle();
    expect(await grant()).toBeNull();
    expect(world.github.ready()).toBe(false);
    expect(world.passes).toHaveLength(1);
  });

  it('handles an event from the same login normally once the marker expired', async () => {
    world.github.permissions.set(HELM_LOGIN, 'admin');
    await world.handle({ kind: 'api' });
    await world.idle();
    world.advance(11 * 60_000);
    world.github.removeLabel(HELM_LOGIN);
    world.github.addLabel(HELM_LOGIN);
    await world.labeled(HELM_LOGIN);
    await world.idle();
    expect(await grant()).toMatchObject({ source: 'label', login: HELM_LOGIN });
    expect(world.passes).toHaveLength(2);
  });

  it('grants nothing when the label cannot be added', async () => {
    vi.spyOn(world.github.client, 'addLabel').mockRejectedValue(new Error('down'));
    expect(await world.handle({ kind: 'api' })).toEqual({ status: 'unavailable', notFound: false });
    expect(await world.item()).toBeNull();
    expect(world.passes).toHaveLength(0);
  });
});
