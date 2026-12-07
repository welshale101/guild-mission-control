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
const secondCrew = '100000000000000011';

type Call = { name: string; payload: unknown };
type InteractionMode = 'button' | 'select' | 'modal' | 'command';

function fakeInteraction(mode: InteractionMode, customId: string, options: {
  guildId?: string;
  userId?: string;
  source?: string;
  messageId?: string;
  values?: string[];
  fields?: Record<string, string>;
  selectFields?: Record<string, string[]>;
  fromMessage?: boolean;
  permissions?: bigint[];
} = {}) {
  const calls: Call[] = [];
  const interaction = {
    id: missionId,
    guildId: options.guildId ?? guildId,
    channelId: options.source ?? controlThreadId,
    customId,
    commandName: customId,
    message: { id: options.messageId ?? controlMessageId },
    memberPermissions: new PermissionsBitField(options.permissions ?? [PermissionFlagsBits.ViewChannel]),
    user: { id: options.userId ?? owner },
    values: options.values ?? [],
    fields: {
      getTextInputValue: (field: string) => options.fields?.[field] ?? '',
      getStringSelectValues: (field: string) => options.selectFields?.[field] ?? [],
    },
    replied: false,
    deferred: false,
    isChatInputCommand: () => mode === 'command',
    isButton: () => mode === 'button',
    isStringSelectMenu: () => mode === 'select',
    isModalSubmit: () => mode === 'modal',
    isFromMessage: () => mode === 'modal' && (options.fromMessage ?? false),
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

const missionBriefing = {
  title: 'Recover a disabled hauler',
  description: 'Bring a rescue shuttle and medical supplies for crew extraction.',
  starts: '2027-01-15 20:00 UTC',
  rally: 'Harbor Station',
};
const namedRoles = 'Support, 1\nMedic, 1';
const legacyMission = { ...missionBriefing, crew: `3\n${namedRoles}` };

function replyText(calls: Call[]): string | undefined {
  return (calls.at(-1)?.payload as { content?: string } | undefined)?.content;
}

function roleSelection(role: string, count: string, customRole = '') {
  return { fromMessage: true, selectFields: { role: [role] }, fields: { count, 'custom-role': customRole } };
}

function crewSeatSummary(calls: Call[]): string | undefined {
  return (calls[0]?.payload as MissionMessage | undefined)?.embeds[0]?.toJSON().fields
    ?.find((field) => field.name === 'Crew seats')?.value;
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
    const modal = postModal(category, 4).toJSON();
    assert.equal(modal.custom_id, `gmc:new:${category}:4`);
    assert.equal(modal.components.length, 5);
    const rolesField = modal.components.at(-1);
    assert.ok(rolesField && 'label' in rolesField && 'component' in rolesField);
    assert.equal(rolesField.label, 'Open crew roles (optional)');
    assert.ok('custom_id' in rolesField.component && 'required' in rolesField.component);
    assert.equal(rolesField.component.custom_id, 'roles');
    assert.equal(rolesField.component.required, false);
    assert.equal('value' in rolesField.component, false);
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
  assert.deepEqual(parseCrew('5\r\nSupport, 2\r\n\r\nMedical, rescue, 1'), {
    capacity: 5, slots: [{ name: 'Support', count: 2 }, { name: 'Medical, rescue', count: 1 }],
  });
  assert.throws(() => parseCrew('0'), /from 1 to 25/);
  assert.throws(() => parseCrew('26'), /from 1 to 25/);
  assert.throws(() => parseCrew('4\nMedic 2'), /Support, 1/);
});

test('member goes from the pinned controls to a published, browsable mission', async (t) => {
  const { store, dispatch } = fixture(t);
  const entry = await dispatch('button', 'gmc:post');
  assert.equal(entry[0]?.name, 'reply');
  const reply = entry[0]?.payload as MissionMessage & { flags: MessageFlags };
  assert.equal(reply.flags, MessageFlags.Ephemeral);
  const size = reply.components[0]?.toJSON().components[0];
  assert.ok(size && 'options' in size);
  assert.equal(size.custom_id, `gmc:draft-size:${missionId}`);
  assert.deepEqual(size.options.map((item) => item.value), Array.from({ length: 25 }, (_, index) => String(index + 1)));
  assert.deepEqual(size.options.filter((item) => item.default).map((item) => item.value), ['4']);
  const category = reply.components[2]?.toJSON().components[0];
  assert.ok(category && 'options' in category);
  assert.equal(category.custom_id, `gmc:draft-category:${missionId}`);
  assert.deepEqual(category.options.map((item) => item.value), [...CATEGORIES]);
  assert.match(crewSeatSummary(entry) ?? '', /General Crew · 4/);

  const updated = await dispatch('select', size.custom_id, { values: ['2'] });
  assert.equal(updated[0]?.name, 'update');
  assert.match(crewSeatSummary(updated) ?? '', /General Crew · 2/);
  const modal = (await dispatch('select', category.custom_id, { values: ['Medical'] }))[0]?.payload as ModalBuilder;
  const briefing = modal.toJSON();
  assert.equal(briefing.custom_id, `gmc:new-draft:${missionId}:Medical`);
  assert.deepEqual(briefing.components.flatMap((field) => 'component' in field && 'custom_id' in field.component ? [field.component.custom_id] : []),
    ['title', 'description', 'starts', 'rally']);

  const output = await dispatch('modal', briefing.custom_id, { fields: missionBriefing, fromMessage: true });
  assert.deepEqual(output.map(({ name }) => name), ['deferReply', 'editReply']);
  assert.match(replyText(output) ?? '', new RegExp(missionThreadId));
  const mission = store.getMission(guildId, missionId);
  assert.equal(mission?.startsAt, '2027-01-15T20:00:00.000Z');
  assert.equal(mission?.category, 'Medical');
  assert.equal(mission?.threadId, missionThreadId);
  assert.equal(mission?.capacity, 2);
  assert.deepEqual(mission?.slots, []);

  const matches = await dispatch('select', 'gmc:filter', { values: ['Medical'] });
  assert.match((matches[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Recover a disabled hauler/);
  const none = await dispatch('select', 'gmc:filter', { values: ['Training'] });
  assert.match((none[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /No active missions/);
});

test('invalid crew sizes and reservations are rejected before posting', async (t) => {
  const { store, dispatch } = fixture(t);
  const size = await dispatch('select', 'gmc:new-size', { values: ['26'] });
  const category = await dispatch('select', 'gmc:new-category:0', { values: ['Medical'] });
  const oversized = await dispatch('modal', 'gmc:new:Medical:26', { fields: missionBriefing });
  for (const response of [size, category, oversized]) {
    assert.match(replyText(response) ?? '', /crew (?:size|capacity|seats)|1(?:–| to )25/i);
  }
  const tooManyRoles = await dispatch('modal', 'gmc:new:Medical:1', { fields: { ...missionBriefing, roles: namedRoles } });
  assert.match(replyText(tooManyRoles) ?? '', /Reserved seats exceed the crew capacity/);
  assert.equal(store.getMission(guildId, missionId), null);
});

test('the legacy category picker and capacity-based role form remain usable', async (t) => {
  const { store, dispatch } = fixture(t);
  const picker = await dispatch('select', 'gmc:new-category', { values: ['Medical'] });
  assert.equal(picker[0]?.name, 'showModal');
  assert.equal((picker[0]?.payload as ModalBuilder).toJSON().custom_id, 'gmc:new:Medical:4');
  const legacy = await dispatch('modal', 'gmc:new:Medical:4', { fields: { ...missionBriefing, roles: namedRoles } });
  assert.match(replyText(legacy) ?? '', /Mission saved/);
  const mission = store.getMission(guildId, missionId);
  assert.equal(mission?.capacity, 4);
  assert.deepEqual(mission?.slots, [{ name: 'Support', count: 1 }, { name: 'Medic', count: 1 }]);
});

test('crew draft rejects invalid role counts and reservations over capacity', async (t) => {
  const { store, dispatch } = fixture(t);
  await dispatch('button', 'gmc:post');
  const roleId = `gmc:draft-role:${missionId}`;
  const sizeId = `gmc:draft-size:${missionId}`;
  assert.match(replyText(await dispatch('select', sizeId, { values: ['26'] })) ?? '', /crew (?:size|capacity|seats)|1(?:–| to )25/i);
  for (const count of ['-1', '1.5', '26']) {
    const response = await dispatch('modal', roleId, roleSelection('role:Engineer', count));
    assert.match(replyText(response) ?? '', /seat count from 0 to 25/);
  }
  const allocated = await dispatch('modal', roleId, roleSelection('role:Coordinator', '3'));
  assert.equal(crewSeatSummary(allocated), 'Coordinator · 3\nGeneral Crew · 1');
  const roleOverflow = await dispatch('modal', roleId, roleSelection('role:Engineer', '2'));
  assert.match(replyText(roleOverflow) ?? '', /Reserved seats exceed the crew capacity/);
  const sizeOverflow = await dispatch('select', sizeId, { values: ['2'] });
  assert.match(replyText(sizeOverflow) ?? '', /Reserved seats exceed the crew capacity/);
  const remaining = await dispatch('modal', roleId, roleSelection('role:Engineer', '1'));
  assert.equal(crewSeatSummary(remaining), 'Coordinator · 3\nEngineer · 1\nGeneral Crew · 0');
  assert.equal(store.getMission(guildId, missionId), null);
});

test('a custom crew role can be added, selected again, changed, and removed before posting', async (t) => {
  const { store, dispatch } = fixture(t);
  await dispatch('button', 'gmc:post');
  const roleId = `gmc:draft-role:${missionId}`;
  const blank = await dispatch('modal', roleId, roleSelection('custom', '1'));
  assert.match(replyText(blank) ?? '', /Crew role name/);
  await dispatch('modal', roleId, roleSelection('role:Engineer', '1'));
  const added = await dispatch('modal', roleId, roleSelection('custom', '1', 'Spotter'));
  assert.equal(crewSeatSummary(added), 'Engineer · 1\nSpotter · 1\nGeneral Crew · 2');

  const opened = await dispatch('button', roleId);
  const editor = (opened[0]?.payload as ModalBuilder).toJSON();
  const field = editor.components[0];
  assert.ok(field && 'component' in field && 'options' in field.component);
  assert.ok(field.component.options.some((option) => option.value === 'role:Spotter' && option.label === 'Spotter'));
  const edited = await dispatch('modal', roleId, roleSelection('role:Spotter', '2'));
  assert.equal(crewSeatSummary(edited), 'Engineer · 1\nSpotter · 2\nGeneral Crew · 1');
  assert.equal((await dispatch('button', roleId))[0]?.name, 'showModal');
  const removed = await dispatch('modal', roleId, roleSelection('role:Spotter', '0'));
  assert.equal(crewSeatSummary(removed), 'Engineer · 1\nGeneral Crew · 3');

  await dispatch('select', `gmc:draft-category:${missionId}`, { values: ['Medical'] });
  await dispatch('modal', `gmc:new-draft:${missionId}:Medical`, { fields: missionBriefing, fromMessage: true });
  assert.deepEqual(store.getMission(guildId, missionId)?.slots, [{ name: 'Engineer', count: 1 }]);
});

test('only the draft creator on the current guild control post can edit or submit it', async (t) => {
  const { store, dispatch } = fixture(t);
  const otherGuild = '100000000000000012';
  store.saveBoard({ guildId: otherGuild, forumId: '100000000000000013', controlThreadId: otherChannel, controlMessageId: '100000000000000014' });
  await dispatch('button', 'gmc:post');
  const roleId = `gmc:draft-role:${missionId}`;
  const sizeId = `gmc:draft-size:${missionId}`;
  const briefingId = `gmc:new-draft:${missionId}:Medical`;
  const attempts = [
    await dispatch('select', sizeId, { userId: crew, values: ['1'] }),
    await dispatch('button', roleId, { userId: crew }),
    await dispatch('modal', roleId, { ...roleSelection('role:Engineer', '1'), userId: crew }),
    await dispatch('modal', briefingId, { fields: missionBriefing, userId: crew, fromMessage: true }),
    await dispatch('select', sizeId, { guildId: otherGuild, source: otherChannel, values: ['1'] }),
    await dispatch('select', `gmc:draft-category:${otherChannel}`, { values: ['Medical'] }),
  ];
  for (const response of attempts) assert.match(replyText(response) ?? '', /start your own crew setup/);
  assert.match(replyText(await dispatch('button', roleId, { source: otherChannel })) ?? '', /current Guild Mission Control post/);
  const wrongModalSource = await dispatch('modal', roleId, { ...roleSelection('role:Engineer', '1'), fromMessage: false });
  assert.match(replyText(wrongModalSource) ?? '', /Open the role form from Post Mission/);
  assert.equal(store.getMission(guildId, missionId), null);
  assert.equal(store.getMission(otherGuild, missionId), null);

  await dispatch('select', `gmc:draft-category:${missionId}`, { values: ['Medical'] });
  await dispatch('modal', briefingId, { fields: missionBriefing, fromMessage: true });
  const published = store.getMission(guildId, missionId);
  assert.equal(published?.ownerId, owner);
  assert.equal(published?.capacity, 4);
  assert.deepEqual(published?.slots, []);
});

test('mission actions validate the thread, permissions, roster, and owner', async (t) => {
  const { store, dispatch } = fixture(t);
  const inMission = { source: missionThreadId, userId: crew };
  await dispatch('modal', 'gmc:new:Medical', { fields: legacyMission });
  assert.equal(store.getMission(guildId, missionId)?.capacity, 3);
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
  assert.deepEqual(select && 'options' in select ? select.options.map((entry) => entry.label) : [], ['Support', 'Medic', 'General Crew']);
  await dispatch('select', `gmc:seat:${missionId}`, { ...inMission, values: ['0'] });
  assert.deepEqual(store.getMission(guildId, missionId)?.roster, [{ userId: crew, role: 'Support' }]);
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
  assert.equal(card.embeds[0]?.toJSON().title, legacyMission.title);
  assert.equal(card.components[0]?.toJSON().components.length, 1);
  const savedLog = await dispatch('button', `gmc:log-board:${missionId}`, { userId: crew });
  assert.match((savedLog[0]?.payload as MissionMessage).embeds[0]?.toJSON().description ?? '', /Need another medic/);
});

test('eligible members contend for named crew roles and can reclaim a released seat', async (t) => {
  const { store, dispatch } = fixture(t);
  const post = await dispatch('button', 'gmc:post');
  const addRole = (post[0]?.payload as MissionMessage).components[1]?.toJSON().components[0];
  assert.ok(addRole && 'label' in addRole && 'custom_id' in addRole);
  assert.equal(addRole.label, 'Add or Edit Crew Role');
  assert.equal(addRole.custom_id, `gmc:draft-role:${missionId}`);
  await dispatch('select', `gmc:draft-size:${missionId}`, { values: ['2'] });
  const opened = await dispatch('button', addRole.custom_id);
  assert.equal(opened[0]?.name, 'showModal');
  const editor = (opened[0]?.payload as ModalBuilder).toJSON();
  assert.equal(editor.custom_id, addRole.custom_id);
  const editorFields = editor.components.flatMap((field) => 'component' in field ? [field.component] : []);
  assert.deepEqual(editorFields.map((field) => 'custom_id' in field ? field.custom_id : undefined), ['role', 'count', 'custom-role']);
  const roleMenu = editorFields[0];
  assert.ok(roleMenu && 'options' in roleMenu);
  for (const option of ['role:Coordinator', 'role:Engineer', 'custom']) {
    assert.ok(roleMenu.options.some((item) => item.value === option));
  }
  for (const [index, role] of ['Coordinator', 'Engineer'].entries()) {
    if (index > 0) assert.equal((await dispatch('button', addRole.custom_id))[0]?.name, 'showModal');
    const reservation = await dispatch('modal', editor.custom_id, roleSelection(`role:${role}`, '1'));
    assert.equal(reservation[0]?.name, 'update');
    assert.ok(crewSeatSummary(reservation)?.includes(`${role} · 1`));
  }
  const category = await dispatch('select', `gmc:draft-category:${missionId}`, { values: ['Crew Recruitment'] });
  const briefing = (category[0]?.payload as ModalBuilder).toJSON();
  assert.equal(briefing.custom_id, `gmc:new-draft:${missionId}:Crew Recruitment`);
  await dispatch('modal', briefing.custom_id, { fields: missionBriefing, fromMessage: true });
  const created = store.getMission(guildId, missionId);
  assert.ok(created);
  const card = missionMessage(created);
  const openRolePicker = card.components[0]?.toJSON().components[0];
  assert.ok(openRolePicker && 'label' in openRolePicker && 'custom_id' in openRolePicker);
  assert.equal(openRolePicker.label, 'Choose Crew Role');
  assert.equal(openRolePicker.custom_id, `gmc:join:${missionId}`);
  const fields = card.embeds[0]?.toJSON().fields;
  assert.equal(fields?.find((field) => field.name === 'Mission lead')?.value, `<@${owner}>`);
  assert.equal(fields?.find((field) => field.name === 'Crew seats filled')?.value, '0 of 2');
  assert.equal(fields?.find((field) => field.name === 'Crew roles')?.value, 'Coordinator · 0/1\nEngineer · 0/1');

  const source = missionThreadId;
  const choose = (userId: string, role: string) => dispatch('select', `gmc:seat:${missionId}`, { source, userId, values: [role] });
  const blocked = await dispatch('select', `gmc:seat:${missionId}`, { source, userId: crew, values: ['0'], permissions: [] });
  assert.match(replyText(blocked) ?? '', /forum you can view/);
  const wrongThread = await dispatch('select', `gmc:seat:${missionId}`, { source: otherChannel, userId: crew, values: ['0'] });
  assert.match(replyText(wrongThread) ?? '', /current post/);
  assert.match(replyText(await choose(owner, '0')) ?? '', /already the mission lead/);
  assert.deepEqual(store.getMission(guildId, missionId), created);

  // Both members open their pickers before either claims the same seat.
  for (const userId of [crew, secondCrew]) {
    const picker = await dispatch('button', openRolePicker.custom_id, { source, userId });
    const payload = picker[0]?.payload as MissionMessage & { flags: MessageFlags };
    assert.equal(payload.flags, MessageFlags.Ephemeral);
    const menu = payload.components[0]?.toJSON().components[0];
    assert.ok(menu && 'options' in menu);
    assert.deepEqual(menu.options.map(({ label, value }) => [label, value]), [['Coordinator', '0'], ['Engineer', '1']]);
  }
  const replies = (await Promise.all([choose(crew, '0'), choose(secondCrew, '0')])).map(replyText);
  assert.equal(replies.filter((response) => response?.startsWith('Crew seat confirmed.')).length, 1);
  assert.equal(replies.filter((response) => response === 'All Coordinator seats are filled.').length, 1);
  const firstClaim = store.getMission(guildId, missionId);
  assert.ok(firstClaim);
  const winner = firstClaim.roster[0];
  assert.ok(winner);
  assert.deepEqual(firstClaim.roster, [{ userId: winner.userId, role: 'Coordinator' }]);
  assert.equal(firstClaim.revision, created.revision + 1);

  assert.match(replyText(await choose(winner.userId, '0')) ?? '', /Crew seat confirmed/);
  assert.deepEqual(store.getMission(guildId, missionId), firstClaim);
  const engineer = winner.userId === crew ? secondCrew : crew;
  assert.match(replyText(await choose(engineer, '1')) ?? '', /Crew seat confirmed/);
  const full = store.getMission(guildId, missionId);
  assert.ok(full);
  assert.equal(full.roster.length, 2);
  assert.ok(full.roster.some((member) => member.userId === engineer && member.role === 'Engineer'));
  const fullRolePicker = missionMessage(full).components[0]?.toJSON().components[0];
  assert.ok(fullRolePicker && 'disabled' in fullRolePicker && fullRolePicker.disabled);

  assert.match(replyText(await dispatch('button', `gmc:leave:${missionId}`, { source, userId: winner.userId })) ?? '', /Crew seat released/);
  const afterLeave = store.getMission(guildId, missionId);
  assert.ok(afterLeave);
  assert.deepEqual(afterLeave.roster, [{ userId: engineer, role: 'Engineer' }]);
  assert.match(replyText(await dispatch('button', `gmc:leave:${missionId}`, { source, userId: winner.userId })) ?? '', /no crew seat to release/);
  assert.deepEqual(store.getMission(guildId, missionId), afterLeave);
  const reopened = await dispatch('button', openRolePicker.custom_id, { source, userId: winner.userId });
  const reopenedMenu = (reopened[0]?.payload as MissionMessage).components[0]?.toJSON().components[0];
  assert.ok(reopenedMenu && 'options' in reopenedMenu);
  assert.deepEqual(reopenedMenu.options.map(({ label }) => label), ['Coordinator']);
  assert.match(replyText(await choose(engineer, '0')) ?? '', /Crew seat confirmed/);
  assert.deepEqual(store.getMission(guildId, missionId)?.roster, [{ userId: engineer, role: 'Coordinator' }]);
  assert.match(replyText(await choose(winner.userId, '1')) ?? '', /Crew seat confirmed/);
  const reclaimed = store.getMission(guildId, missionId);
  assert.ok(reclaimed);
  assert.equal(reclaimed.roster.length, 2);
  assert.ok(reclaimed.roster.some((member) => member.userId === winner.userId && member.role === 'Engineer'));
  assert.equal(reclaimed.revision, created.revision + 5);
  assert.equal(reclaimed.syncedRevision, reclaimed.revision);
  assert.deepEqual(store.history(guildId, missionId).map(({ kind, userId, detail }) => [kind, userId, detail]), [
    ['joined', winner.userId, 'Engineer'], ['role_changed', engineer, 'Coordinator'], ['left', winner.userId, 'Coordinator'],
    ['joined', engineer, 'Engineer'], ['joined', winner.userId, 'Coordinator'], ['created', owner, created.title],
  ]);
});

test('missions without named roles keep the Join Crew control and general seat', async (t) => {
  const { store, dispatch } = fixture(t);
  await dispatch('button', 'gmc:post');
  await dispatch('select', `gmc:draft-size:${missionId}`, { values: ['1'] });
  await dispatch('select', `gmc:draft-category:${missionId}`, { values: ['Medical'] });
  await dispatch('modal', `gmc:new-draft:${missionId}:Medical`, { fields: missionBriefing, fromMessage: true });
  const mission = store.getMission(guildId, missionId);
  assert.ok(mission);
  assert.equal(mission.capacity, 1);
  assert.deepEqual(mission.slots, []);
  const join = missionMessage(mission).components[0]?.toJSON().components[0];
  assert.ok(join && 'label' in join && 'custom_id' in join);
  assert.equal(join.label, 'Join Crew');
  assert.equal(join.custom_id, `gmc:join:${missionId}`);

  const member = { source: missionThreadId, userId: crew };
  const picker = await dispatch('button', join.custom_id, member);
  const menu = (picker[0]?.payload as MissionMessage).components[0]?.toJSON().components[0];
  assert.ok(menu && 'options' in menu);
  assert.deepEqual(menu.options.map(({ label, value }) => [label, value]), [['General Crew', 'general']]);
  const claim = await dispatch('select', `gmc:seat:${missionId}`, { ...member, values: ['general'] });
  assert.match(replyText(claim) ?? '', /Crew seat confirmed/);
  assert.deepEqual(store.getMission(guildId, missionId)?.roster, [{ userId: crew, role: null }]);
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
  const output = await dispatch('modal', 'gmc:new:Medical', { fields: legacyMission });
  assert.match(replyText(output) ?? '', /Mission saved.*retry automatically/);
  assert.equal(store.getMission(guildId, missionId)?.threadId, null);
  assert.equal(store.pendingMissions()[0]?.id, missionId);
});

test('mission lists and audit logs expose older records on subsequent pages', async (t) => {
  const { store, dispatch } = fixture(t);
  await dispatch('modal', 'gmc:new:Medical', { fields: legacyMission });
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
