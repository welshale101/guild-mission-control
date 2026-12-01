import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MessageFlags, PermissionFlagsBits, PermissionsBitField, type Interaction, type ModalBuilder } from 'discord.js';
import { CATEGORIES, DomainError, type Mission } from '../src/domain.js';
import { Store } from '../src/store.js';
import { createInteractionHandler, parseCrew, parseStartsAt } from '../src/discord/interactions.js';
import { dashboardMessage, missionMessage, postModal, type MissionMessage } from '../src/discord/ui.js';

const guildId = '100000000000000001';
const owner = '100000000000000002';
const crew = '100000000000000003';
const forumId = '100000000000000004';
const controlThreadId = '100000000000000005';
const controlMessageId = '100000000000000006';
const missionId = '100000000000000007';
const missionThreadId = '100000000000000008';
const otherChannel = '100000000000000009';
const moderator = '100000000000000010';

type Call = { name: string; payload: unknown };
type InteractionMode = 'button' | 'select' | 'modal' | 'command';

function fakeInteraction(mode: InteractionMode, customId: string, options: {
  userId?: string;
  source?: string;
  messageId?: string;
  values?: string[];
  fields?: Record<string, string>;
  permissions?: bigint[];
} = {}) {
  const calls: Call[] = [];
  const interaction = {
    id: missionId,
    guildId,
    channelId: options.source ?? controlThreadId,
    customId,
    commandName: customId,
    message: { id: options.messageId ?? controlMessageId },
    memberPermissions: new PermissionsBitField(options.permissions ?? [PermissionFlagsBits.ViewChannel]),
    user: { id: options.userId ?? owner },
    values: options.values ?? [],
    fields: { getTextInputValue: (field: string) => options.fields?.[field] ?? '' },
    replied: false,
    deferred: false,
    isChatInputCommand: () => mode === 'command',
    isButton: () => mode === 'button',
    isStringSelectMenu: () => mode === 'select',
    isModalSubmit: () => mode === 'modal',
    async reply(payload: unknown) {
      interaction.replied = true;
      calls.push({ name: 'reply', payload });
    },
    async showModal(payload: unknown) {
      interaction.replied = true;
      calls.push({ name: 'showModal', payload });
    },
    async deferReply(payload: unknown) {
      interaction.deferred = true;
      calls.push({ name: 'deferReply', payload });
    },
    async deferUpdate() {
      interaction.deferred = true;
      calls.push({ name: 'deferUpdate', payload: undefined });
    },
    async editReply(payload: unknown) {
      interaction.replied = true;
      calls.push({ name: 'editReply', payload });
    },
    async update(payload: unknown) {
      interaction.replied = true;
      calls.push({ name: 'update', payload });
    },
  };
  return { interaction: interaction as unknown as Interaction, calls };
}

function fixture(t: TestContext, syncFails = false) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.saveBoard({ guildId, forumId, controlThreadId, controlMessageId });
  const handle = createInteractionHandler({
    store,
    logger: { warn: () => undefined, error: () => undefined },
    async setupBoard() { throw new DomainError('Choose an accessible forum.'); },
    async syncMission(guild, id) {
      if (syncFails) throw new Error('Discord unavailable');
      store.recordThread(guild, id, missionThreadId);
      const mission = store.getMission(guild, id);
      assert.ok(mission);
      store.markSynced(guild, id, mission.revision);
      return mission;
    },
  });
  async function dispatch(mode: InteractionMode, customId: string, options?: Parameters<typeof fakeInteraction>[2]) {
    const { interaction, calls } = fakeInteraction(mode, customId, options);
    await handle(interaction);
    return calls;
  }
  return { store, dispatch };
}

const newMission = {
  title: 'Recover a disabled hauler',
  description: 'Bring a rescue shuttle and medical supplies for crew extraction.',
  starts: '2027-01-15 20:00 UTC',
  rally: 'Harbor Station',
  crew: '3\nPilot, 1\nMedic, 1',
};

function replyText(calls: Call[]): string | undefined {
  return (calls.at(-1)?.payload as { content?: string } | undefined)?.content;
}

test('dashboard contains seven controls and each category builds a Discord-compatible form', () => {
  const dashboard = dashboardMessage();
  const labels = dashboard.components.flatMap((row) => row.toJSON().components.map((component) => (
    'label' in component ? component.label : undefined
  )));
  assert.deepEqual(labels, [
    'Post Mission', 'Browse Missions', 'My Missions', 'Mission History',
    'Notification Preferences', 'Player Profile', 'Help and Instructions',
  ]);
  const portal = dashboardMessage('https://missions.example.org').components.at(-1)?.toJSON().components.at(-1);
  assert.ok(portal && 'url' in portal);
  assert.equal(portal.url, 'https://missions.example.org');
  assert.equal(dashboardMessage('http://localhost:3000').components.at(-1)?.toJSON().components.length, 3);
  for (const category of CATEGORIES) {
    const modal = postModal(category).toJSON();
    assert.equal(modal.custom_id, `gmc:new:${category}`);
    assert.equal(modal.components.length, 5);
  }
});

test('start times require a real date and explicit time zone', () => {
  assert.equal(parseStartsAt(''), null);
  assert.equal(parseStartsAt('2028-02-29 21:14 UTC'), '2028-02-29T21:14:00.000Z');
  assert.equal(parseStartsAt('2027-01-15T15:00-05:00'), '2027-01-15T20:00:00.000Z');
  assert.equal(parseStartsAt('2027-01-15T03:05:22+05:30'), '2027-01-14T21:35:22.000Z');
  assert.throws(() => parseStartsAt('2027-02-29T18:00Z'), /valid start time/);
  assert.throws(() => parseStartsAt('2027-01-15 18:00'), /valid start time/);
  assert.throws(() => parseStartsAt('2027-01-15T18:00+15:00'), /valid start time/);
});

test('crew parser preserves role names and validates count syntax', () => {
  assert.deepEqual(parseCrew('5\r\nPilot, 2\r\n\r\nMedical, rescue, 1'), {
    capacity: 5, slots: [{ name: 'Pilot', count: 2 }, { name: 'Medical, rescue', count: 1 }],
  });
  assert.throws(() => parseCrew('0'), /from 1 to 25/);
  assert.throws(() => parseCrew('26'), /from 1 to 25/);
  assert.throws(() => parseCrew('4\nMedic 2'), /Pilot, 1/);
});

test('member goes from the pinned controls to a published, browsable mission', async (t) => {
  const { store, dispatch } = fixture(t);
  const entry = await dispatch('button', 'gmc:post');
  assert.equal(entry[0]?.name, 'reply');
  const reply = entry[0]?.payload as MissionMessage & { flags: MessageFlags };
  assert.equal(reply.flags, MessageFlags.Ephemeral);
  const select = reply.components[0]?.toJSON().components[0];
  assert.deepEqual(select && 'options' in select ? select.options.map((entry) => entry.value) : [], [...CATEGORIES]);
  const modal = (await dispatch('select', 'gmc:new-category', { values: ['Medical'] }))[0]?.payload as ModalBuilder;
  assert.equal(modal.toJSON().custom_id, 'gmc:new:Medical');

  const output = await dispatch('modal', 'gmc:new:Medical', { fields: newMission });
  assert.deepEqual(output.map(({ name }) => name), ['deferReply', 'editReply']);
  assert.match(replyText(output) ?? '', new RegExp(missionThreadId));
  const mission = store.getMission(guildId, missionId);
  assert.equal(mission?.startsAt, '2027-01-15T20:00:00.000Z');
  assert.equal(mission?.category, 'Medical');
  assert.equal(mission?.threadId, missionThreadId);

  const matches = await dispatch('select', 'gmc:filter', { values: ['Medical'] });
  assert.match((matches[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Recover a disabled hauler/);
  const none = await dispatch('select', 'gmc:filter', { values: ['Training'] });
  assert.match((none[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /No active missions/);
});

test('mission actions validate the thread, permissions, roster, and owner', async (t) => {
  const { store, dispatch } = fixture(t);
  const inMission = { source: missionThreadId, userId: crew };
  await dispatch('modal', 'gmc:new:Medical', { fields: newMission });
  const wrongThread = await dispatch('select', `gmc:seat:${missionId}`, { source: otherChannel, userId: crew, values: ['0'] });
  assert.match(replyText(wrongThread) ?? '', /current post/);
  const missingPermission = await dispatch('button', `gmc:join:${missionId}`, { ...inMission, permissions: [] });
  assert.match(replyText(missingPermission) ?? '', /forum you can view/);
  const unexpectedHelp = await dispatch('modal', `gmc:assistance:${missionId}`, { ...inMission, fields: { note: 'Need a medic.' } });
  assert.match(replyText(unexpectedHelp) ?? '', /crew member/);
  const unexpectedStatus = await dispatch('select', `gmc:status:${missionId}`, { ...inMission, values: ['completed'] });
  assert.match(replyText(unexpectedStatus) ?? '', /lead or a moderator/);
  assert.deepEqual(store.getMission(guildId, missionId)?.roster, []);
  assert.equal(store.getMission(guildId, missionId)?.status, 'open');

  const picker = await dispatch('button', `gmc:join:${missionId}`, inMission);
  const select = (picker[0]?.payload as MissionMessage).components[0]?.toJSON().components[0];
  assert.deepEqual(select && 'options' in select ? select.options.map((entry) => entry.label) : [], ['Pilot', 'Medic', 'General Crew']);
  await dispatch('select', `gmc:seat:${missionId}`, { ...inMission, values: ['0'] });
  assert.deepEqual(store.getMission(guildId, missionId)?.roster, [{ userId: crew, role: 'Pilot' }]);
  await dispatch('modal', `gmc:assistance:${missionId}`, { ...inMission, fields: { note: 'Need another medic.' } });
  assert.equal(store.getMission(guildId, missionId)?.assistance, 'Need another medic.');

  await dispatch('select', `gmc:status:${missionId}`, {
    source: missionThreadId, userId: moderator,
    permissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageThreads], values: ['completed'],
  });
  assert.equal(store.getMission(guildId, missionId)?.status, 'completed');
  const history = await dispatch('button', 'gmc:history');
  assert.match((history[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Completed/);
  const log = await dispatch('button', `gmc:log:${missionId}`, inMission);
  assert.match((log[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Requested assistance/);

  store.clearThread(guildId, missionId, missionThreadId);
  const details = await dispatch('select', 'gmc:details', { userId: crew, values: [missionId] });
  const card = details[0]?.payload as MissionMessage;
  assert.equal(card.embeds[0]?.toJSON().title, newMission.title);
  assert.equal(card.components[0]?.toJSON().components.length, 1);
  const savedLog = await dispatch('button', `gmc:log-board:${missionId}`, { userId: crew });
  assert.match((savedLog[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Need another medic/);
});

test('profile and preferences are scoped to the interacting member', async (t) => {
  const { store, dispatch } = fixture(t);
  await dispatch('button', 'gmc:preference:assistance:on', { userId: crew });
  await dispatch('button', 'gmc:preference:assistance:on', { userId: crew });
  assert.deepEqual(store.getPreferences(guildId, crew), { newMissions: false, missionUpdates: false, assistance: true });
  assert.equal(store.getPreferences(guildId, owner).assistance, false);

  const profile = { handle: 'HarborPilot', ships: 'Rescue shuttle', roles: 'Medic' };
  await dispatch('modal', 'gmc:save-profile', { userId: crew, fields: profile });
  assert.deepEqual(store.getProfile(guildId, crew), profile);
  assert.equal(store.getProfile(guildId, owner), null);
  const badSource = await dispatch('button', 'gmc:profile', { userId: crew, messageId: otherChannel });
  assert.match(replyText(badSource) ?? '', /current Guild Mission Control post/);
  const badSetup = await dispatch('command', 'gmc-setup');
  assert.equal(replyText(badSetup), 'Choose an accessible forum.');
});

test('a failed forum synchronization preserves the mission and tells the member', async (t) => {
  const { store, dispatch } = fixture(t, true);
  const output = await dispatch('modal', 'gmc:new:Medical', { fields: newMission });
  assert.match(replyText(output) ?? '', /Mission saved.*retry automatically/);
  assert.equal(store.getMission(guildId, missionId)?.threadId, null);
  assert.equal(store.pendingMissions()[0]?.id, missionId);
});

test('mission lists and audit logs expose older records on subsequent pages', async (t) => {
  const { store, dispatch } = fixture(t);
  await dispatch('modal', 'gmc:new:Medical', { fields: newMission });
  const actor = { guildId, userId: owner };
  for (let index = 0; index < 9; index++) {
    const id = String(100000000000000100n + BigInt(index));
    const thread = String(100000000000000200n + BigInt(index));
    store.createMission(actor, forumId, {
      category: 'Medical', title: `Medical Mission ${index}`, description: 'Briefing',
      startsAt: null, rally: '', capacity: 1, slots: [],
    }, id);
    store.recordThread(guildId, id, thread);
  }
  const list = await dispatch('button', 'gmc:page:active:8:Medical');
  const listEmbed = (list[0]?.payload as MissionMessage).embeds[0]?.toJSON();
  assert.equal(listEmbed?.footer?.text, 'Page 2');
  assert.match(listEmbed?.description ?? '', /Recover a disabled hauler/);

  for (let index = 0; index < 12; index++) store.requestAssistance(actor, missionId, `Help request number ${index}.`);
  const firstLog = await dispatch('button', `gmc:log-board:${missionId}`);
  assert.doesNotMatch((firstLog[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Help request number 0/);
  const olderLog = await dispatch('button', `gmc:log-board-page:${missionId}:10`);
  const auditEmbed = (olderLog[0]?.payload as MissionMessage).embeds[0]?.toJSON();
  assert.equal(auditEmbed?.footer?.text, 'Page 2');
  assert.match(auditEmbed?.description ?? '', /Help request number 0/);
  assert.match(auditEmbed?.description ?? '', /Posted mission/);
});

test('the public card remains within Discord payload limits at maximum crew and briefing size', () => {
  const slots = Array.from({ length: 10 }, (_, index) => ({ name: `${'*'.repeat(38)}${index}`, count: 2 }));
  const mission: Mission = {
    id: missionId, guildId, ownerId: owner, forumId, threadId: missionThreadId,
    title: '*'.repeat(90), description: '_'.repeat(1000), category: 'Crew Recruitment',
    status: 'open', startsAt: '2027-01-15T20:00:00.000Z', rally: '*'.repeat(150),
    capacity: 25, slots, roster: Array.from({ length: 25 }, (_, index) => ({
      userId: String(100000000000000100n + BigInt(index)), role: slots[Math.floor(index / 2)]?.name ?? null,
    })),
    createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
    revision: 26, syncedRevision: 26, assistance: '*'.repeat(500),
  };
  const result = missionMessage(mission);
  assert.ok(result.embeds[0] && result.embeds[0].length <= 6000);
  const json = result.embeds[0].toJSON();
  assert.equal(json.footer?.text, `GMC mission ${missionId}`);
  assert.ok(json.fields?.every(({ value }) => value.length <= 1024));
  assert.deepEqual(result.allowedMentions.parse, []);
});
