import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ChannelFlagsBitField, ChannelType, Collection, PermissionsBitField, type ChatInputCommandInteraction, type Client } from 'discord.js';
import { readConfig } from '../src/config.js';
import { createBoardSetup, setupCommand } from '../src/discord/board.js';
import { DiscordSync, missionPostName } from '../src/discord/sync.js';
import { missionMessage, type MissionMessage } from '../src/discord/ui.js';
import { createHttp } from '../src/http.js';
import { Store } from '../src/store.js';

const guildId = '111111111111111111';
const forumId = '222222222222222222';
const missionId = '333333333333333333';
const threadId = '444444444444444444';
const ownerId = '555555555555555555';
const crewId = '666666666666666666';
const botId = '777777777777777777';

test('runtime configuration and the guild-only setup command validate their inputs', () => {
  const defaults = readConfig({ DISCORD_TOKEN: 'test-token' });
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 3000);
  assert.equal(defaults.logLevel, 'info');
  assert.equal(readConfig({ DISCORD_TOKEN: 'test-token', DISCORD_GUILD_ID: guildId }).guildId, guildId);
  assert.throws(() => readConfig({ DISCORD_TOKEN: 'replace-me' }), /DISCORD_TOKEN/);
  assert.throws(() => readConfig({ DISCORD_TOKEN: 'test-token', DISCORD_GUILD_ID: 'bad' }), /DISCORD_GUILD_ID/);
  assert.throws(() => readConfig({ DISCORD_TOKEN: 'test-token', PORT: '1.5' }), /PORT/);
  const command = setupCommand.toJSON();
  assert.equal(command.name, 'gmc-setup');
  assert.equal(command.default_member_permissions, '16');
  assert.deepEqual(command.contexts, [0]);
});

test('Fastify separates liveness from Discord and SQLite readiness', async (t) => {
  const store = new Store(':memory:');
  let discordReady = false;
  const app = createHttp(() => discordReady && store.ping());
  t.after(async () => {
    await app.close();
    store.close();
  });
  assert.equal((await app.inject('/healthz')).statusCode, 200);
  assert.equal((await app.inject('/readyz')).statusCode, 503);
  discordReady = true;
  assert.deepEqual((await app.inject('/readyz')).json(), { status: 'ready' });
  store.close();
  assert.equal((await app.inject('/readyz')).statusCode, 503);
  assert.equal((await app.inject('/healthz')).statusCode, 200);
});

test('setup preserves an unrelated pinned forum post and does not bind that forum', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const permissions = new PermissionsBitField('Administrator');
  const pinned = {
    id: threadId,
    ownerId,
    name: 'Existing server notice',
    flags: new ChannelFlagsBitField('Pinned'),
  };
  const forum = {
    id: forumId,
    type: ChannelType.GuildForum,
    permissionsFor: () => permissions,
    threads: { fetchActive: async () => ({ threads: new Collection([[threadId, pinned]]) }) },
  };
  const interaction = {
    guild: {
      id: guildId,
      channels: { fetch: async () => forum },
      members: { me: { id: botId }, fetch: async () => ({ id: ownerId }) },
    },
    memberPermissions: permissions,
    options: { getChannel: () => ({ id: forumId }) },
    deferReply: async () => {},
    user: { id: ownerId },
  } as unknown as ChatInputCommandInteraction;
  await assert.rejects(createBoardSetup(store)(interaction), /already has a pinned post/);
  assert.equal(store.board(guildId), null);
});

test('forum sync keeps one readable starter preview through recovery and a roster update', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.saveBoard({ guildId, forumId, controlThreadId: '123', controlMessageId: '123' });
  const mission = store.createMission({ guildId, userId: ownerId }, forumId, {
    category: 'Mining', title: 'Ore run from Relay Station', description: 'Bring hauling equipment.\nUse the west pad.', rally: '',
    startsAt: null, capacity: 2, slots: [{ name: 'Coordinator', count: 1 }],
  }, missionId);
  let payload: MissionMessage;
  let creates = 0;
  let edits = 0;
  let replies = 0;
  const clientUser = { id: botId };
  const thread = {
    id: threadId,
    parentId: forumId,
    type: ChannelType.PublicThread,
    ownerId: botId,
    name: missionPostName(mission.title, missionId),
    client: { user: clientUser },
    archived: false,
    locked: false,
    fetchStarterMessage: async () => ({
      author: clientUser,
      content: payload.content,
      embeds: payload.embeds.map((embed) => embed.toJSON()),
      components: payload.components.map((row) => row.toJSON()),
      edit: async (next: MissionMessage) => { payload = next; edits += 1; },
    }),
    send: async () => { replies += 1; },
  };
  const active = new Map<string, typeof thread>();
  const forum = {
    id: forumId,
    type: ChannelType.GuildForum,
    guildId,
    client: { user: clientUser },
    availableTags: [{ name: 'Mining', id: 'tag' }],
    permissionsFor: (member: { id: string }) => new PermissionsBitField(member.id === crewId ? ['ViewChannel'] : []),
    threads: {
      fetch: async (id: string) => active.get(id),
      fetchActive: async () => ({ threads: active }),
      fetchArchived: async () => ({ threads: [], hasMore: false }),
      create: async (options: { message: MissionMessage; appliedTags: string[]; name: string }) => {
        assert.deepEqual(options.appliedTags, ['tag']);
        assert.equal(options.name, thread.name);
        assert.deepEqual(options.message.allowedMentions, { parse: [] });
        creates += 1;
        payload = options.message;
        active.set(thread.id, thread);
        throw new Error('Response lost after Discord created the post');
      },
    },
  };
  const client = {
    channels: { fetch: async () => forum },
  } as unknown as Client;
  const sync = new DiscordSync(client, store, { warn: () => {} }, guildId);
  await assert.rejects(sync.syncMission(guildId, missionId), /Response lost/);
  assert.equal(store.getMission(guildId, missionId)?.threadId, null);
  const regularMember = { id: crewId };
  const permissions = forum.permissionsFor(regularMember);
  assert.ok(permissions.has('ViewChannel'));
  assert.equal(permissions.has('ManageThreads'), false);
  assert.deepEqual(store.getPreferences(guildId, regularMember.id), { newMissions: false, missionUpdates: false, assistance: false });
  assert.equal(store.outboxSummary(guildId).total, 0);
  const visibleThread = await forum.threads.fetch(threadId);
  assert.ok(visibleThread);
  assert.equal(visibleThread.type, ChannelType.PublicThread);
  assert.equal(visibleThread.parentId, forumId);
  const starter = await visibleThread.fetchStarterMessage();
  assert.equal(starter.content, '2 open crew seats · Bring hauling equipment. Use the west pad.');
  const join = starter.components[0]?.components[0];
  assert.ok(join && 'label' in join && 'custom_id' in join);
  assert.equal(join.custom_id, `gmc:join:${missionId}`);
  assert.equal(join.label, 'Choose Crew Role');

  assert.equal((await sync.syncMission(guildId, missionId)).threadId, threadId);
  store.join({ guildId, userId: crewId }, missionId, 'Coordinator');
  const updated = await sync.syncMission(guildId, missionId);
  assert.equal(updated.revision, updated.syncedRevision);
  assert.equal(updated.roster[0]?.userId, crewId);
  assert.equal((await visibleThread.fetchStarterMessage()).content, '1 open crew seat · Bring hauling equipment. Use the west pad.');
  assert.equal(creates, 1);
  assert.equal(edits, 2);
  assert.equal(replies, 0);
});

function archiveFixture(t: TestContext, options: {
  state?: 'new' | 'published' | 'recovering';
  archived?: boolean;
  locked?: boolean;
  failFirstArchive?: boolean;
  failFirstEdit?: boolean;
} = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.saveBoard({ guildId, forumId, controlThreadId: '123', controlMessageId: '123' });
  const actor = { guildId, userId: ownerId };
  const mission = store.createMission(actor, forumId, {
    category: 'Mining', title: 'Relay Station mining contracts', description: 'Bring a mining ship.', rally: 'Relay Station',
    startsAt: null, capacity: 2, slots: [],
  }, missionId);
  const state = options.state ?? 'published';
  let exists = state !== 'new';
  if (state === 'published') {
    store.recordThread(guildId, missionId, threadId);
    store.markSynced(guildId, missionId, mission.revision);
  }
  const actions: string[] = [];
  let payload = missionMessage(mission);
  let failArchive = options.failFirstArchive;
  let failEdit = options.failFirstEdit;
  const clientUser = { id: botId };
  function saveCard(operation: string, next: MissionMessage): void {
    const status = next.embeds[0]?.toJSON().fields?.find((field) => field.name === 'Status')?.value;
    actions.push(`${operation} ${status}`);
    payload = next;
  }
  const thread = {
    id: threadId, parentId: forumId, type: ChannelType.PublicThread, ownerId: botId,
    name: missionPostName(mission.title, missionId), client: { user: clientUser },
    archived: options.archived ?? false, locked: options.locked ?? false, archiveTimestamp: Date.now(),
    async setArchived(archived: boolean) {
      actions.push(archived ? 'archive' : 'unarchive');
      if (archived && failArchive) {
        failArchive = false;
        throw new Error('Discord rejected the archive');
      }
      thread.archived = archived;
      return thread;
    },
    fetchStarterMessage: async () => ({
      author: clientUser, embeds: payload.embeds.map((embed) => embed.toJSON()),
      edit: async (next: MissionMessage) => {
        if (failEdit) { failEdit = false; throw new Error('Discord rejected the card edit'); }
        saveCard('edit', next);
      },
    }),
  };
  const threadList = (archived: boolean) => new Collection(exists && thread.archived === archived ? [[threadId, thread]] : []);
  const forum = {
    id: forumId, type: ChannelType.GuildForum, guildId,
    client: { user: clientUser }, availableTags: [{ name: 'Mining', id: 'tag' }],
    threads: {
      fetch: async () => exists ? thread : null,
      fetchActive: async () => ({ threads: threadList(false) }),
      fetchArchived: async () => ({ threads: threadList(true), hasMore: false }),
      create: async ({ message }: { message: MissionMessage }) => {
        assert.equal(exists, false);
        exists = true;
        saveCard('create', message);
        return thread;
      },
    },
  };
  const client = { channels: { fetch: async () => forum } } as unknown as Client;
  const sync = new DiscordSync(client, store, { warn: () => {} }, guildId);
  return { actions, actor, store, sync, thread };
}

test('forum sync archives completed missions after updating the card and keeps their history', async (t) => {
  for (const state of ['published', 'recovering', 'new'] as const) {
    await t.test(state, async (subtest) => {
      const { actions, actor, store, sync, thread } = archiveFixture(subtest, { state });
      store.setStatus(actor, missionId, 'completed');
      const updated = await sync.syncMission(guildId, missionId);
      assert.deepEqual(actions, [state === 'new' ? 'create Completed' : 'edit Completed', 'archive']);
      assert.equal(thread.archived, true);
      assert.equal(thread.locked, false);
      assert.equal(updated.threadId, threadId);
      assert.equal(updated.syncedRevision, updated.revision);
      assert.equal(store.history(guildId, missionId)[0]?.detail, 'completed');
      assert.equal(store.listMissions(guildId, { view: 'history', userId: ownerId, limit: 10, offset: 0 })[0]?.id, missionId);
      await sync.syncMission(guildId, missionId);
      assert.equal(actions.length, 2);
    });
  }
});

test('failed completion card and archive operations leave a durable pending revision', async (t) => {
  const { actions, actor, store, sync, thread } = archiveFixture(t, { failFirstEdit: true, failFirstArchive: true });
  store.setStatus(actor, missionId, 'completed');
  await assert.rejects(sync.syncMission(guildId, missionId), /rejected the card edit/);
  assert.deepEqual(actions, []);
  assert.equal(store.pendingMissions()[0]?.id, missionId);
  await assert.rejects(sync.retryNow(guildId, missionId), /rejected the archive/);
  assert.deepEqual(actions, ['edit Completed', 'archive']);
  assert.equal(thread.archived, false);
  assert.equal(store.pendingMissions()[0]?.id, missionId);
  await sync.retryNow(guildId, missionId);
  assert.deepEqual(actions, ['edit Completed', 'archive', 'edit Completed', 'archive']);
  assert.equal(thread.archived, true);
  assert.deepEqual(store.pendingMissions(), []);
});

test('forum sync preserves cancellation, prior archives and moderator locks', async (t) => {
  const scenarios = [
    { status: 'cancelled', archived: false, locked: false, expected: ['edit Cancelled'] },
    { status: 'cancelled', archived: true, locked: false, expected: ['unarchive', 'edit Cancelled', 'archive'] },
    { status: 'completed', archived: true, locked: false, expected: ['unarchive', 'edit Completed', 'archive'] },
    { status: 'completed', archived: true, locked: true, expected: [] },
  ] as const;
  for (const { status, archived, locked, expected } of scenarios) {
    await t.test(`${status}, archived=${archived}, locked=${locked}`, async (subtest) => {
      const { actions, actor, store, sync, thread } = archiveFixture(subtest, { archived, locked });
      store.setStatus(actor, missionId, status);
      if (locked) {
        await assert.rejects(sync.syncMission(guildId, missionId), /locked by a moderator/);
        assert.equal(store.pendingMissions()[0]?.id, missionId);
      } else {
        await sync.syncMission(guildId, missionId);
      }
      assert.deepEqual(actions, expected);
      assert.equal(thread.archived, archived);
      assert.equal(thread.locked, locked);
    });
  }
});

test('thread names fit Discord limits and preserve the recovery identifier', () => {
  const title = '😀'.repeat(45);
  const name = missionPostName(title, missionId);
  assert.ok(name.length <= 100);
  assert.equal(name.isWellFormed(), true);
  assert.ok(name.endsWith(missionId));
});

test('notification worker checks current forum permissions before sending opted-in DMs', { timeout: 2000 }, async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const hiddenUserId = '888888888888888888';
  const defaultUserId = '999999999999999999';
  const optedOutUserId = '101010101010101010';
  const noticesOff = { newMissions: false, missionUpdates: false, assistance: false };
  for (const userId of [crewId, hiddenUserId]) {
    store.setPreferences(guildId, userId, { ...noticesOff, newMissions: true });
  }
  store.setPreferences(guildId, optedOutUserId, noticesOff);
  assert.deepEqual(store.getPreferences(guildId, defaultUserId), noticesOff);
  const mission = store.createMission({ guildId, userId: ownerId }, forumId, {
    category: 'Mining', title: 'Ore run from Relay Station', description: 'Bring a mining ship.', rally: '',
    startsAt: null, capacity: 2, slots: [],
  }, missionId);
  store.recordThread(guildId, missionId, threadId);
  store.markSynced(guildId, missionId, mission.revision);
  assert.deepEqual(store.pendingNotifications().map(({ userId }) => userId).sort(), [crewId, hiddenUserId]);
  const deliveries: { userId: string; nonce: string }[] = [];
  const forum = {
    id: forumId,
    type: ChannelType.GuildForum,
    permissionsFor: (member: { id: string }) =>
      new PermissionsBitField(member.id === hiddenUserId ? [] : ['ViewChannel']),
    threads: { fetch: async () => ({ id: threadId, parentId: forumId, type: ChannelType.PublicThread }) },
  };
  const guild = {
    available: true,
    channels: { fetch: async () => forum },
    members: {
      fetch: async ({ user: id }: { user: string }) => ({
        id,
        user: { bot: false },
        send: async ({ nonce }: { nonce: string }) => { deliveries.push({ userId: id, nonce }); },
      }),
    },
  };
  const client = {
    isReady: () => true,
    guilds: { cache: new Map([[guildId, guild]]) },
  } as unknown as Client;
  const sync = new DiscordSync(client, store, { warn: () => {} }, guildId);
  const finished = Promise.withResolvers<void>();
  const markSent = store.markNotificationSent.bind(store);
  t.mock.method(store, 'markNotificationSent', (id: string) => {
    markSent(id);
    if (!store.pendingNotifications().length) finished.resolve();
  });
  sync.tick();
  await finished.promise;
  await sync.stop();
  assert.deepEqual(deliveries.map(({ userId }) => userId), [crewId]);
  assert.match(deliveries[0]?.nonce ?? '', /^[a-f0-9]{25}$/);
});
