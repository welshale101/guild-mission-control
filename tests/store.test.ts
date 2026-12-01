import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DomainError, missionInput, type MissionInput, type Preferences } from '../src/domain.js';
import { Store } from '../src/store.js';

const guildId = 'guild-one';
const secondGuildId = 'guild-two';
const lead = { guildId, userId: 'lead' };
const pilot = { guildId, userId: 'pilot' };
const engineer = { guildId, userId: 'engineer' };
const visitor = { guildId, userId: 'visitor' };
const moderator = { guildId, userId: 'moderator', manage: true };
const forumId = 'forum-one';
const id = 'mission-one';
const input: MissionInput = {
  title: 'Salvage at North Outpost',
  category: 'Salvage',
  description: 'Meet at the station before departure.',
  rally: 'North Outpost',
  startsAt: '2026-12-01T01:00:00-05:00',
  capacity: 2,
  slots: [{ name: 'Pilot', count: 1 }],
};
const allNotices: Preferences = { newMissions: true, missionUpdates: true, assistance: true };

test('mission input validates reservations, limits and date values', () => {
  assert.throws(() => missionInput({ ...input, title: '   ' }), DomainError);
  assert.throws(() => missionInput({ ...input, capacity: 26 }), /capacity/);
  assert.throws(() => missionInput({ ...input, startsAt: 'unknown' }), /start time/);
  assert.throws(() => missionInput({ ...input, slots: [{ name: 'Pilot', count: 2 }, { name: 'Engineer', count: 1 }] }), /Reserved seats/);
  assert.throws(() => missionInput({ ...input, slots: [{ name: 'Pilot', count: 1 }, { name: 'Ｐilot ', count: 1 }] }), /different name/);
  assert.equal(missionInput({ ...input, rally: '  North Outpost  ' }).rally, 'North Outpost');
  assert.equal(missionInput(input).startsAt, '2026-12-01T06:00:00.000Z');
});

test('mission creation is idempotent within a guild and retains one event', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  assert.throws(() => store.createMission(lead, forumId, { ...input, description: '' }, id), DomainError);
  assert.equal(store.getMission(guildId, id), null);
  const first = store.createMission(lead, forumId, input, id);
  assert.deepEqual(store.createMission(lead, forumId, { ...input, title: 'A replayed payload' }, id), first);
  assert.deepEqual(store.history(guildId, id).map((event) => event.kind), ['created']);
  assert.equal(first.status, 'open');
  assert.equal(first.ownerId, lead.userId);
  assert.equal(first.revision, 1);
  assert.deepEqual(first.roster, []);
  assert.throws(() => store.createMission(pilot, forumId, input, id), DomainError);
  assert.equal(store.getMission(secondGuildId, id), null);
});

test('reserved and general seats enforce capacity across database connections', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gmc-roster-'));
  const path = join(directory, 'state.sqlite');
  const first = new Store(path);
  const second = new Store(path);
  t.after(() => {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });
  first.createMission(lead, forumId, input, id);
  assert.throws(() => first.join(lead, id, null), /mission lead/);
  assert.deepEqual(first.join(pilot, id, 'pILOT').roster, [{ userId: 'pilot', role: 'Pilot' }]);
  assert.throws(() => second.join(engineer, id, 'Pilot'), /seats are filled/);
  assert.throws(() => second.join(engineer, id, 'Gunner'), /unavailable/);
  const crew = second.join(engineer, id, null);
  assert.equal(crew.roster.length, 2);
  assert.throws(() => first.join(visitor, id, null), /general seats are filled/);
  assert.deepEqual(second.join(engineer, id, null), crew);
  assert.throws(() => second.join(engineer, id, 'Pilot'), /seats are filled/);
  assert.deepEqual(first.getMission(guildId, id), crew);

  first.leave(pilot, id);
  const changed = second.join(engineer, id, 'Pilot');
  assert.deepEqual(changed.roster, [{ userId: 'engineer', role: 'Pilot' }]);
  assert.equal(first.join(visitor, id, null).roster.length, 2);
  assert.deepEqual(second.history(guildId, id).map((event) => event.kind),
    ['joined', 'role_changed', 'left', 'joined', 'joined', 'created']);
});

test('mission lifecycle and assistance enforce ownership, participation and guild scope', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createMission(lead, forumId, input, id);
  assert.throws(() => store.setStatus(pilot, id, 'cancelled'), /mission lead or a moderator/);
  assert.throws(() => store.setStatus({ ...moderator, guildId: secondGuildId }, id, 'cancelled'), /unavailable/);
  assert.throws(() => store.requestAssistance(moderator, id, 'Need transport'), /crew member/);
  store.join(pilot, id, 'Pilot');
  const started = store.setStatus(lead, id, 'in_progress');
  assert.equal(started.status, 'in_progress');
  assert.deepEqual(store.setStatus(lead, id, 'in_progress'), started);
  assert.throws(() => store.join(visitor, id, null), /no longer recruiting/);
  const requested = store.requestAssistance(pilot, id, 'Need transport');
  assert.equal(requested.assistance, 'Need transport');
  assert.deepEqual(store.requestAssistance(pilot, id, 'Need transport'), requested);
  assert.equal(store.leave(pilot, id).roster.length, 0);
  const finished = store.setStatus(moderator, id, 'completed');
  assert.equal(finished.status, 'completed');
  assert.throws(() => store.requestAssistance(lead, id, 'More assistance'), /active missions/);
  assert.throws(() => store.leave(pilot, id), /roster is closed/);
  assert.throws(() => store.setStatus(moderator, id, 'open'), /unavailable/);
  assert.deepEqual(store.history(guildId, id, 3).map(({ kind, userId, detail }) => [kind, userId, detail]), [
    ['status', 'moderator', 'completed'], ['left', 'pilot', 'Pilot'], ['assistance', 'pilot', 'Need transport'],
  ]);
  assert.equal(store.history(guildId, id, 1, 1)[0]?.kind, 'left');
  assert.deepEqual(store.history(secondGuildId, id), []);
});

test('board and profile records persist and lists partition active, personal and terminal missions', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gmc-storage-'));
  let store: Store | undefined;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const path = join(directory, 'data', 'gmc.sqlite');
  store = new Store(path);
  assert.equal(store.ping(), true);
  assert.equal(store.board(guildId), null);
  const board = { guildId, forumId, controlThreadId: 'controls', controlMessageId: 'panel' };
  store.saveBoard(board);
  const profile = { handle: "Pilot's Example", ships: 'Salvage rig', roles: 'Engineer' };
  store.setProfile(guildId, pilot.userId, profile);
  store.setPreferences(guildId, pilot.userId, allNotices);
  store.createMission(lead, forumId, input, id);
  store.createMission(lead, forumId, { ...input, category: 'Mining' }, 'mission-two');
  store.recordThread(guildId, id, 'thread-one');
  store.recordThread(guildId, 'mission-two', 'thread-two');
  store.join(pilot, id, 'Pilot');
  store.leave(pilot, id);
  store.setStatus(lead, id, 'cancelled');
  store.createMission({ ...lead, guildId: secondGuildId }, 'other-forum', input, id);
  store.close();
  assert.equal(store.ping(), false);

  store = new Store(path);
  assert.deepEqual(store.board(guildId), board);
  assert.equal(store.board(secondGuildId), null);
  assert.deepEqual(store.getProfile(guildId, pilot.userId), profile);
  assert.equal(store.getProfile(secondGuildId, pilot.userId), null);
  assert.deepEqual(store.getPreferences(guildId, pilot.userId), allNotices);
  assert.deepEqual(store.getPreferences(secondGuildId, pilot.userId), { newMissions: false, missionUpdates: false, assistance: false });
  const base = { userId: pilot.userId, limit: 10, offset: 0 };
  assert.deepEqual(store.listMissions(guildId, { ...base, view: 'active' }).map((mission) => mission.id), ['mission-two']);
  assert.deepEqual(store.listMissions(guildId, { ...base, view: 'active', category: 'Salvage' }), []);
  assert.deepEqual(store.listMissions(guildId, { ...base, view: 'mine' }).map((mission) => mission.id), [id]);
  assert.deepEqual(store.listMissions(guildId, { ...base, view: 'mine', userId: visitor.userId }), []);
  assert.deepEqual(store.listMissions(secondGuildId, { ...base, view: 'mine' }), []);
  assert.deepEqual(store.listMissions(guildId, { ...base, view: 'history' }).map((mission) => mission.id), [id]);
  assert.deepEqual(store.listMissions(guildId, { ...base, view: 'history', offset: 1 }), []);
  assert.deepEqual(store.listMissions(secondGuildId, { ...base, view: 'active' }), []);
});

test('member availability and forum filters apply before pagination', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());

  for (const missionId of ['01-open', '02-full', '03-started', '06-pending']) {
    store.createMission(lead, forumId, input, missionId);
    if (missionId !== '06-pending') store.recordThread(guildId, missionId, `thread-${missionId}`);
  }
  store.join(pilot, '01-open', null);
  store.join(pilot, '02-full', null);
  store.join(engineer, '02-full', 'Pilot');
  store.setStatus(lead, '03-started', 'in_progress');
  store.createMission(lead, 'retired-forum', input, '04-other-forum');
  store.recordThread(guildId, '04-other-forum', 'old-thread');
  store.createMission({ ...lead, guildId: secondGuildId }, 'other-guild-forum', input, '05-other-guild');
  store.recordThread(secondGuildId, '05-other-guild', 'other-guild-thread');

  const query = { view: 'active', userId: visitor.userId, forumId, limit: 1, offset: 0 } as const;
  assert.deepEqual(store.listMissions(guildId, { ...query, hasSpace: true }).map((mission) => mission.id), ['01-open']);
  assert.deepEqual(store.listMissions(guildId, { ...query, hasSpace: true, offset: 1 }), []);
  assert.deepEqual(store.listMissions(guildId, { ...query, status: 'in_progress' }).map((mission) => mission.id), ['03-started']);
  assert.deepEqual(store.listMissions(guildId, { ...query, status: 'in_progress', hasSpace: true }), []);
  assert.deepEqual(store.listMissions(guildId, { ...query, status: 'open', hasSpace: false }).map((mission) => mission.id), ['02-full']);
  assert.deepEqual(store.listMissions(guildId, { ...query, forumId: 'other-guild-forum' }), []);
});

test('console and assistance queries limit data to the selected guild and forum', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const title = 'Contracts with a literal 50%_ bonus';
  const oldForumId = 'retired-forum';
  store.setPreferences(guildId, pilot.userId, allNotices);
  store.createMission(lead, forumId, { ...input, title }, id);
  store.recordThread(guildId, id, 'thread-one');
  store.requestAssistance(lead, id, 'Current forum assistance');
  store.createMission(lead, oldForumId, { ...input, title: 'Contracts with a 5003 bonus' }, 'zz-old');
  store.recordThread(guildId, 'zz-old', 'old-thread');
  store.requestAssistance(lead, 'zz-old', 'Other forum assistance');
  const otherLead = { ...lead, guildId: secondGuildId };
  store.createMission(otherLead, 'other-guild-forum', { ...input, title }, id);
  store.recordThread(secondGuildId, id, 'other-guild-thread');
  store.requestAssistance(otherLead, id, 'Other guild assistance');

  assert.deepEqual(store.assistanceRequests(guildId, 1, forumId).map((mission) => mission.id), [id]);
  assert.equal(store.latestAssistance(guildId, id)?.detail, 'Current forum assistance');
  assert.equal(store.latestAssistance(secondGuildId, id)?.detail, 'Other guild assistance');
  const consoleQuery = { view: 'attention', limit: 1, offset: 0 } as const;
  assert.deepEqual(store.consoleMissions(guildId, { ...consoleQuery, forumId }).map((mission) => mission.id), [id]);
  assert.deepEqual(store.consoleMissions(guildId, { ...consoleQuery, search: '%_' }).map((mission) => mission.id), [id]);
  assert.deepEqual(store.consoleMissions(guildId, { ...consoleQuery, search: 'zz-old' }).map((mission) => mission.id), ['zz-old']);
  assert.deepEqual(store.consoleMissions(guildId, { ...consoleQuery, forumId: 'other-guild-forum' }), []);
  assert.deepEqual(store.missionCounts(guildId, '2026-01-01', forumId), {
    open: 1, inProgress: 0, assistance: 1, unsynced: 1, closedRecently: 0,
  });
  assert.deepEqual(store.pendingMissions(1, guildId, [], forumId).map((mission) => mission.id), [id]);
  assert.deepEqual(store.recentEvents(guildId, 1, forumId).map(({ missionId, detail }) => [missionId, detail]),
    [[id, 'Current forum assistance']]);
  assert.equal(store.outboxSummary(guildId).total, 4);
  assert.equal(store.outboxSummary(guildId, forumId).total, 2);
});

test('portal maintenance detects any data owned by another guild', () => {
  const writers = [
    (store: Store, target: string) => store.saveBoard({ guildId: target, forumId, controlThreadId: 'control', controlMessageId: 'message' }),
    (store: Store, target: string) => store.createMission({ ...lead, guildId: target }, forumId, input, id),
    (store: Store, target: string) => store.setPreferences(target, lead.userId, allNotices),
    (store: Store, target: string) => store.setProfile(target, lead.userId, { handle: 'Pilot', roles: '', ships: '' }),
  ];
  for (const write of writers) {
    const store = new Store(':memory:');
    try {
      assert.equal(store.hasOtherGuildData(guildId), false);
      write(store, guildId);
      assert.equal(store.hasOtherGuildData(guildId), false);
      assert.equal(store.hasOtherGuildData(secondGuildId), true);
    } finally {
      store.close();
    }
  }
});

test('forum synchronization preserves concurrent revisions and compare-and-clears thread bindings', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.createMission(lead, forumId, input, id);
  store.createMission({ ...lead, guildId: secondGuildId }, 'forum-two', input, 'other');
  assert.deepEqual(store.pendingMissions(25, guildId, [id]), []);
  assert.deepEqual(store.pendingMissions(25, secondGuildId).map((mission) => mission.id), ['other']);
  store.markSynced(guildId, id, 1);
  assert.equal(store.getMission(guildId, id)?.syncedRevision, 0);
  store.recordThread(guildId, id, 'thread-one');
  store.recordThread(guildId, id, 'wrong-thread');
  assert.equal(store.getMission(guildId, id)?.threadId, 'thread-one');
  const changed = store.join(pilot, id, 'Pilot');
  store.markSynced(guildId, id, 1);
  assert.equal(store.pendingMissions(25, guildId)[0]?.revision, changed.revision);
  store.markSynced(guildId, id, changed.revision + 1);
  assert.equal(store.pendingMissions(25, guildId).length, 1);
  store.markSynced(guildId, id, changed.revision);
  assert.deepEqual(store.pendingMissions(25, guildId), []);
  store.clearThread(guildId, id, 'wrong-thread');
  assert.equal(store.getMission(guildId, id)?.threadId, 'thread-one');
  store.clearThread(guildId, id, 'thread-one');
  assert.equal(store.pendingMissions(25, guildId)[0]?.syncedRevision, 0);
  assert.equal(store.getMission(guildId, id)?.threadId, null);
});

test('v1 upgrade requeues linked completed missions once and preserves mission data', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gmc-archive-upgrade-'));
  const path = join(directory, 'gmc.sqlite');
  let store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const fixtures = [
    { id: 'completed-synced', status: 'completed', linked: true, synced: true },
    { id: 'completed-pending', status: 'completed', linked: true, synced: false },
    { id: 'completed-unlinked', status: 'completed', linked: false, synced: false },
    { id: 'cancelled', status: 'cancelled', linked: true, synced: true },
    { id: 'underway', status: 'in_progress', linked: true, synced: true },
  ] as const;
  store.setPreferences(guildId, pilot.userId, allNotices);
  const before = fixtures.map((fixture) => {
    store.createMission(lead, forumId, input, fixture.id);
    if (fixture.linked) store.recordThread(guildId, fixture.id, `thread-${fixture.id}`);
    store.join(pilot, fixture.id, 'Pilot');
    const mission = store.setStatus(lead, fixture.id, fixture.status);
    if (fixture.synced) store.markSynced(guildId, fixture.id, mission.revision);
    return { ...mission, syncedRevision: fixture.synced ? mission.revision : mission.syncedRevision };
  });
  const history = store.history(guildId, 'completed-synced');
  const notices = store.pendingNotifications();
  store.close();

  // Version 1 has the same tables. Remove the upgrade marker to represent a populated pre-upgrade file.
  const seed = new DatabaseSync(path);
  try {
    assert.equal(seed.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version, 2);
    seed.exec('DELETE FROM schema_migrations WHERE version = 2');
  } finally {
    seed.close();
  }

  store = new Store(path);
  assert.equal(store.ping(), true);
  for (const mission of before) {
    const syncedRevision = mission.id === 'completed-synced' ? mission.revision - 1 : mission.syncedRevision;
    assert.deepEqual(store.getMission(guildId, mission.id), { ...mission, syncedRevision });
  }
  assert.deepEqual(store.history(guildId, 'completed-synced'), history);
  assert.deepEqual(store.pendingNotifications(), notices);
  assert.deepEqual(store.pendingMissions().map((mission) => mission.id).sort(),
    ['completed-pending', 'completed-synced', 'completed-unlinked']);

  const migrated = store.getMission(guildId, 'completed-synced');
  assert.ok(migrated);
  store.markSynced(guildId, migrated.id, migrated.revision);
  store.close();
  store = new Store(path);
  assert.equal(store.getMission(guildId, migrated.id)?.syncedRevision, migrated.revision);
  assert.deepEqual(store.pendingMissions().map((mission) => mission.id).sort(), ['completed-pending', 'completed-unlinked']);
});

test('store refuses to open a database from a newer schema', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gmc-future-schema-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'gmc.sqlite');
  const store = new Store(path);
  store.close();
  const database = new DatabaseSync(path);
  try {
    database.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (3, '2026-12-01T00:00:00.000Z')");
    assert.throws(() => new Store(path), /requires a newer version/);
    assert.equal(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version, 3);
  } finally {
    database.close();
  }
});

test('notification outbox applies opt-in, scope, recipient rules, retries and opt-out', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (const member of [lead, pilot, engineer]) store.setPreferences(guildId, member.userId, allNotices);
  store.setPreferences(secondGuildId, visitor.userId, allNotices);
  store.createMission(lead, forumId, input, id);
  store.createMission(lead, forumId, input, id);
  assert.deepEqual(store.pendingNotifications(), []);
  store.recordThread(guildId, id, 'thread-one');
  const arrivals = store.pendingNotifications(25, guildId);
  assert.deepEqual(arrivals.map((notice) => notice.userId).sort(), [engineer.userId, pilot.userId]);
  assert.ok(arrivals.every((notice) => notice.kind === 'newMissions' && notice.detail === input.title));
  assert.deepEqual(store.pendingNotifications(25, secondGuildId), []);
  for (const notice of arrivals) store.markNotificationSent(notice.id);

  store.join(pilot, id, 'Pilot');
  store.setStatus(lead, id, 'in_progress');
  const [status] = store.pendingNotifications();
  assert.ok(status);
  assert.equal(status.kind, 'missionUpdates');
  assert.equal(status.userId, pilot.userId);
  assert.equal(status.detail, 'in_progress');
  store.retryNotification(status.id, 0);
  assert.equal(store.pendingNotifications()[0]?.attempts, 1);
  store.retryNotification(status.id, 60_000);
  assert.deepEqual(store.pendingNotifications(), []);
  store.setPreferences(guildId, pilot.userId, { ...allNotices, missionUpdates: false });
  store.setPreferences(guildId, pilot.userId, allNotices);

  store.requestAssistance(pilot, id, 'Bring a tug');
  store.requestAssistance(pilot, id, 'Also bring a medic');
  const assistance = store.pendingNotifications();
  assert.equal(assistance.length, 4);
  assert.deepEqual([...new Set(assistance.map((notice) => notice.userId))].sort(), ['engineer', 'lead']);
  assert.deepEqual(assistance.map((notice) => notice.detail).sort(), ['Also bring a medic', 'Also bring a medic', 'Bring a tug', 'Bring a tug']);
  assert.ok(assistance.every((notice) => notice.kind === 'assistance'));
  store.setPreferences(guildId, engineer.userId, { ...allNotices, assistance: false });
  assert.ok(store.pendingNotifications().every((notice) => notice.userId === lead.userId));
  for (const notice of store.pendingNotifications()) store.dropNotification(notice.id);
  assert.deepEqual(store.pendingNotifications(), []);

  store.setStatus(moderator, id, 'completed');
  assert.deepEqual(store.pendingNotifications().map(({ userId, kind, detail }) => [userId, kind, detail]).sort(), [
    ['lead', 'missionUpdates', 'completed'], ['pilot', 'missionUpdates', 'completed'],
  ]);
});

test('online backup restores SQLite and migration export round-trips shared schema and values', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gmc-backup-'));
  const original = new Store(join(directory, 'original.sqlite'));
  const exported = new DatabaseSync(':memory:');
  let restored: Store | undefined;
  t.after(() => {
    original.close();
    exported.close();
    restored?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const detail = "Capture a pilot's log\nCoordinates \\ Sigil π";
  original.setPreferences(guildId, pilot.userId, allNotices);
  const mission = original.createMission(lead, forumId, { ...input, description: detail }, id);
  original.setProfile(guildId, pilot.userId, { handle: 'Pilot', ships: 'Salvage rig', roles: 'Pilot' });
  original.recordThread(guildId, id, 'thread-one');
  const path = join(directory, 'backups', 'mission.sqlite');
  await original.backup(path);
  const existingFile = join(directory, 'backups', 'occupied.sqlite');
  writeFileSync(existingFile, 'keep this file');
  await assert.rejects(() => original.backup(existingFile), { code: 'EEXIST' });
  assert.equal(readFileSync(existingFile, 'utf8'), 'keep this file');
  restored = new Store(path);
  assert.equal(restored.getMission(guildId, id)?.description, detail);
  assert.equal(restored.getProfile(guildId, pilot.userId)?.ships, 'Salvage rig');
  assert.equal(restored.pendingNotifications()[0]?.detail, mission.title);

  const dump = original.exportPostgres();
  assert.match(dump, /^BEGIN;\nSET LOCAL standard_conforming_strings = on;/);
  exported.exec(dump.replace('SET LOCAL standard_conforming_strings = on;\n', ''));
  assert.equal(exported.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version, 2);
  assert.equal(exported.prepare('SELECT description FROM missions WHERE id = ?').get(id)?.description, detail);
  assert.equal(exported.prepare('SELECT user_id FROM notification_outbox').get()?.user_id, pilot.userId);
  assert.deepEqual(exported.prepare('PRAGMA foreign_key_check').all(), []);
});
