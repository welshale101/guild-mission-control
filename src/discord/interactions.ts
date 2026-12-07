import {
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type ModalMessageModalSubmitInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { FastifyBaseLogger } from 'fastify';
import { boundedText, DomainError, isActive, normalizedRole, type Actor, type Board, type Category, type Mission, type MissionInput, type Status } from '../domain.js';
import type { Store } from '../store.js';
import { safeError } from './errors.js';
import {
  activityPageSize,
  activityView,
  allowedMentions,
  assistanceModal,
  categoryPicker,
  crewPicker,
  crewRoleModal,
  crewRoleOptions,
  crewSetup,
  defaultCrewSize,
  draftedPostModal,
  helpView,
  missionDetails,
  missionList,
  missionPageSize,
  missionUrl,
  optionCategory,
  postModal,
  preferenceKey,
  preferencesView,
  prefix,
  profileModal,
  profileView,
  statusPicker,
  type MissionView,
} from './ui.js';

type MemberInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

interface Dependencies {
  store: Store;
  syncMission(guildId: string, missionId: string): Promise<Mission>;
  setupBoard(interaction: ChatInputCommandInteraction): Promise<void>;
  logger: Pick<FastifyBaseLogger, 'warn' | 'error'>;
}

class InputError extends Error {}

type CrewPlan = Pick<MissionInput, 'capacity' | 'slots'>;
type CrewDraft = CrewPlan & { guildId: string; userId: string; expiresAt: number; updating?: boolean };
const crewDraftLifetimeMs = 15 * 60_000;

export function parseStartsAt(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const error = 'Enter a valid start time such as 2027-01-15 20:00 UTC or 2027-01-15T15:00-05:00.';
  const date = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?( ?UTC|Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!date) throw new InputError(error);
  const [, day, time, second, offset] = date;
  const local = `${day}T${time}:${second ?? '00'}`;
  const localTimestamp = Date.parse(`${local}Z`);
  if (!Number.isFinite(localTimestamp) || new Date(localTimestamp).toISOString().slice(0, 19) !== local) throw new InputError(error);
  if (!offset || /^[a-z ]+$/i.test(offset)) return new Date(localTimestamp).toISOString();
  const hours = Number(offset.slice(1, 3));
  const minutes = Number(offset.slice(4));
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) throw new InputError(error);
  const offsetMinutes = (hours * 60 + minutes) * (offset.startsWith('-') ? -1 : 1);
  return new Date(localTimestamp - offsetMinutes * 60_000).toISOString();
}

function parseCrewSize(input: string, error = 'Choose a crew size from 1 to 25. The mission lead has a separate seat.'): number {
  const capacity = Number(input);
  if (!/^\d{1,2}$/.test(input) || capacity < 1 || capacity > 25) {
    throw new InputError(error);
  }
  return capacity;
}

function crewLines(input: string): string[] {
  return input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function parseCrewRoles(entries: string[]): MissionInput['slots'] {
  return entries.map((entry) => {
    const separator = entry.lastIndexOf(',');
    const name = entry.slice(0, separator).trim();
    const count = entry.slice(separator + 1).trim();
    if (separator < 1 || !name || !/^\d{1,2}$/.test(count) || Number(count) < 1) {
      throw new InputError('Enter each reserved role on its own line using the format Support, 1.');
    }
    return { name, count: Number(count) };
  });
}

export function parseCrew(input: string): CrewPlan {
  const [size = '', ...entries] = crewLines(input);
  return {
    capacity: parseCrewSize(size, 'Enter the number of crew seats from 1 to 25 on the first line. The mission lead has a separate seat.'),
    slots: parseCrewRoles(entries),
  };
}

function validateCrewPlan(capacity: number, slots: CrewPlan['slots']): void {
  if (slots.length > 10) throw new DomainError('Enter up to 10 named crew roles.');
  if (slots.reduce((total, slot) => total + slot.count, 0) > capacity) {
    throw new DomainError('Reserved seats exceed the crew capacity.');
  }
}

function actorFor(interaction: MemberInteraction): Actor {
  if (!interaction.guildId || !interaction.memberPermissions?.has(PermissionFlagsBits.ViewChannel)) {
    throw new InputError('Open Guild Mission Control from a forum you can view in the Discord server.');
  }
  return {
    guildId: interaction.guildId,
    userId: interaction.user.id,
    manage: interaction.memberPermissions.has(PermissionFlagsBits.ManageThreads),
  };
}

function dashboardSource(interaction: MemberInteraction, board: Board): void {
  if (interaction.channelId !== board.controlThreadId) throw new InputError('Open the current Guild Mission Control post to use this control.');
}

function missionSource(store: Store, interaction: MemberInteraction, board: Board, missionId: string): Mission {
  if (!/^\d{15,22}$/.test(missionId)) throw new InputError('Open a mission post from the mission board to use this control.');
  const mission = store.getMission(board.guildId, missionId);
  if (!mission || mission.forumId !== board.forumId || mission.threadId !== interaction.channelId) {
    throw new InputError('Open the current post for this mission to use this control.');
  }
  return mission;
}

function dashboardMission(store: Store, interaction: MemberInteraction, actor: Actor, board: Board, missionId: string): Mission {
  dashboardSource(interaction, board);
  const mission = store.getMission(board.guildId, missionId);
  if (!mission || mission.forumId !== board.forumId) throw new InputError('Choose a mission from the current board.');
  const onCrew = actor.userId === mission.ownerId || mission.roster.some((member) => member.userId === actor.userId);
  if (!mission.threadId && isActive(mission.status) && !onCrew) throw new InputError('Choose a published mission from the current board.');
  return mission;
}

function canManage(actor: Actor, mission: Mission): void {
  if (actor.userId !== mission.ownerId && !actor.manage) {
    throw new InputError('The mission lead or a moderator can manage this mission.');
  }
}

function categoryFrom(value: string): Category {
  const category = optionCategory(value);
  if (!category) throw new InputError('Select a mission category from the menu.');
  return category;
}

function statusFrom(value: string): Status {
  if (value === 'in_progress' || value === 'completed' || value === 'cancelled') return value;
  throw new InputError('Select a mission status from the menu.');
}

function viewFrom(value: string): MissionView {
  if (value === 'active' || value === 'mine' || value === 'history') return value;
  throw new InputError('Open the mission list again to choose a page.');
}

function offsetFrom(value: string, pageSize: number): number {
  const offset = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(offset) || offset % pageSize !== 0) {
    throw new InputError('Open the list again to choose a page.');
  }
  return offset;
}

type ExistingReply = MemberInteraction | ChatInputCommandInteraction;

async function showError(interaction: ExistingReply, content: string): Promise<void> {
  const payload = { content, allowedMentions, embeds: [], components: [] };
  if (interaction.deferred && !interaction.replied) {
    await interaction.editReply(payload);
  } else if (interaction.replied) {
    await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
  } else {
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
}

export function createInteractionHandler({ store, syncMission, setupBoard, logger }: Dependencies) {
  const crewDrafts = new Map<string, CrewDraft>();

  function startCrewDraft(actor: Actor, id: string): CrewDraft {
    const now = Date.now();
    for (const [key, draft] of crewDrafts) if (draft.expiresAt <= now) crewDrafts.delete(key);
    const draft: CrewDraft = {
      guildId: actor.guildId, userId: actor.userId, capacity: defaultCrewSize, slots: [], expiresAt: now + crewDraftLifetimeMs,
    };
    crewDrafts.set(id, draft);
    return draft;
  }

  function crewDraft(actor: Actor, id: string): CrewDraft {
    const draft = crewDrafts.get(id);
    const now = Date.now();
    if (!draft || draft.expiresAt <= now || draft.guildId !== actor.guildId || draft.userId !== actor.userId) {
      throw new InputError('Open Post Mission again to start your own crew setup.');
    }
    if (draft.updating) throw new InputError('Wait for the crew setup to refresh, then try again.');
    draft.expiresAt = now + crewDraftLifetimeMs;
    return draft;
  }

  async function updateCrewDraft(
    interaction: StringSelectMenuInteraction | ModalMessageModalSubmitInteraction,
    id: string,
    draft: CrewDraft,
    plan: CrewPlan,
  ): Promise<void> {
    validateCrewPlan(plan.capacity, plan.slots);
    draft.updating = true;
    try {
      await interaction.update(crewSetup(id, plan.capacity, plan.slots));
      draft.capacity = plan.capacity;
      draft.slots = plan.slots;
    } finally {
      draft.updating = false;
    }
  }

  function getList(actor: Actor, view: MissionView, offset = 0, category?: Category) {
    const items = store.listMissions(actor.guildId, {
      view,
      userId: actor.userId,
      limit: missionPageSize + 1,
      offset,
      ...(category ? { category } : {}),
    });
    return missionList(view, items, offset, category);
  }

  async function confirmSaved(interaction: MemberInteraction, mission: Mission, message: string): Promise<void> {
    let published: Mission;
    try {
      published = await syncMission(mission.guildId, mission.id);
    } catch (error) {
      logger.warn({ guildId: mission.guildId, missionId: mission.id, error: safeError(error) },
        'Saved mission pending Discord synchronization');
      await interaction.editReply({ content: `${message} The forum update will retry automatically.`, allowedMentions, embeds: [], components: [] });
      return;
    }
    const url = missionUrl(published);
    await interaction.editReply({
      content: url ? `${message} [Open the mission post](${url}).` : `${message} The forum post is being prepared.`,
      allowedMentions,
      embeds: [],
      components: [],
    });
  }

  function reply(interaction: ButtonInteraction, payload: ReturnType<typeof categoryPicker>) {
    return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }

  async function onButton(interaction: ButtonInteraction, actor: Actor, board: Board, action: string, args: string[]) {
    const [key = '', value = '', filter = 'all'] = args;
    switch (action) {
      case 'post':
      case 'browse':
      case 'mine':
      case 'history':
      case 'preferences':
      case 'profile':
      case 'help': {
        dashboardSource(interaction, board);
        if (interaction.message.id !== board.controlMessageId) {
          throw new InputError('Open the current Guild Mission Control post to use this control.');
        }
        if (action === 'post') {
          const draft = startCrewDraft(actor, interaction.id);
          await reply(interaction, crewSetup(interaction.id, draft.capacity, draft.slots));
        }
        if (action === 'browse') await reply(interaction, getList(actor, 'active'));
        if (action === 'mine' || action === 'history') await reply(interaction, getList(actor, action));
        if (action === 'preferences') await reply(interaction, preferencesView(store.getPreferences(actor.guildId, actor.userId)));
        if (action === 'profile') await reply(interaction, profileView(store.getProfile(actor.guildId, actor.userId)));
        if (action === 'help') await reply(interaction, helpView());
        return;
      }
      case 'draft-role': {
        dashboardSource(interaction, board);
        const draft = crewDraft(actor, key);
        await interaction.showModal(crewRoleModal(key, draft.slots));
        return;
      }
      case 'page': {
        dashboardSource(interaction, board);
        await interaction.update(getList(actor, viewFrom(key), offsetFrom(value, missionPageSize), filter === 'all' ? undefined : categoryFrom(filter)));
        return;
      }
      case 'preference': {
        dashboardSource(interaction, board);
        const field = preferenceKey(key);
        if (!field || (value !== 'on' && value !== 'off')) throw new InputError('Open Notification Preferences to select a setting.');
        const preferences = store.getPreferences(actor.guildId, actor.userId);
        const next = { ...preferences, [field]: value === 'on' };
        store.setPreferences(actor.guildId, actor.userId, next);
        await interaction.update(preferencesView(next));
        return;
      }
      case 'edit-profile':
        dashboardSource(interaction, board);
        await interaction.showModal(profileModal(store.getProfile(actor.guildId, actor.userId)));
        return;
      case 'join': {
        const mission = missionSource(store, interaction, board, key);
        if (mission.status !== 'open') throw new InputError('Join crew while the mission is recruiting.');
        if (mission.ownerId === actor.userId) throw new InputError('As mission lead, you already have a seat.');
        const picker = crewPicker(mission, actor.userId);
        if (!picker) throw new InputError('All crew seats are currently filled.');
        await reply(interaction, picker);
        return;
      }
      case 'leave': {
        const mission = missionSource(store, interaction, board, key);
        if (!mission.roster.some((member) => member.userId === actor.userId)) {
          throw new InputError('You have no crew seat to release.');
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const updated = store.leave(actor, mission.id);
        await confirmSaved(interaction, updated, 'Crew seat released.');
        return;
      }
      case 'assist': {
        const mission = missionSource(store, interaction, board, key);
        if (!isActive(mission.status)) throw new InputError('Use an active mission to request assistance.');
        if (mission.ownerId !== actor.userId && !mission.roster.some((member) => member.userId === actor.userId)) {
          throw new InputError('Join the crew to request assistance for this mission.');
        }
        await interaction.showModal(assistanceModal(mission));
        return;
      }
      case 'manage': {
        const mission = missionSource(store, interaction, board, key);
        canManage(actor, mission);
        if (!isActive(mission.status)) throw new InputError('This mission is closed.');
        await reply(interaction, statusPicker(mission));
        return;
      }
      case 'log':
      case 'log-board': {
        const fromDashboard = action === 'log-board';
        const mission = fromDashboard ? dashboardMission(store, interaction, actor, board, key) : missionSource(store, interaction, board, key);
        await reply(interaction, activityView(mission, store.history(actor.guildId, mission.id, activityPageSize + 1), 0, fromDashboard));
        return;
      }
      case 'log-page':
      case 'log-board-page': {
        const fromDashboard = action === 'log-board-page';
        const mission = fromDashboard ? dashboardMission(store, interaction, actor, board, key) : missionSource(store, interaction, board, key);
        const offset = offsetFrom(value, activityPageSize);
        const events = store.history(actor.guildId, mission.id, activityPageSize + 1, offset);
        await interaction.update(activityView(mission, events, offset, fromDashboard));
        return;
      }
      default:
        throw new InputError('Open the current Guild Mission Control post for updated controls.');
    }
  }

  async function onSelect(interaction: StringSelectMenuInteraction, actor: Actor, board: Board, action: string, key: string) {
    const value = interaction.values[0] ?? '';
    switch (action) {
      case 'draft-size': {
        dashboardSource(interaction, board);
        const draft = crewDraft(actor, key);
        const capacity = parseCrewSize(value);
        await updateCrewDraft(interaction, key, draft, { capacity, slots: draft.slots });
        return;
      }
      case 'draft-category':
        dashboardSource(interaction, board);
        crewDraft(actor, key);
        await interaction.showModal(draftedPostModal(categoryFrom(value), key));
        return;
      case 'new-size':
        dashboardSource(interaction, board);
        await interaction.update(categoryPicker(parseCrewSize(value)));
        return;
      case 'new-category':
        dashboardSource(interaction, board);
        await interaction.showModal(postModal(categoryFrom(value), key ? parseCrewSize(key) : defaultCrewSize));
        return;
      case 'filter':
        dashboardSource(interaction, board);
        await interaction.update(getList(actor, 'active', 0, value === 'all' ? undefined : categoryFrom(value)));
        return;
      case 'details': {
        const mission = dashboardMission(store, interaction, actor, board, value);
        await interaction.reply({ ...missionDetails(mission), flags: MessageFlags.Ephemeral });
        return;
      }
      case 'seat': {
        const mission = missionSource(store, interaction, board, key);
        const slot = /^\d+$/.test(value) ? mission.slots[Number(value)] : undefined;
        if (value !== 'general' && !slot) throw new InputError('Open Join Crew again and select an available seat.');
        await interaction.deferUpdate();
        const updated = store.join(actor, mission.id, slot?.name ?? null);
        await confirmSaved(interaction, updated, 'Crew seat confirmed.');
        return;
      }
      case 'status': {
        const mission = missionSource(store, interaction, board, key);
        await interaction.deferUpdate();
        const updated = store.setStatus(actor, mission.id, statusFrom(value));
        await confirmSaved(interaction, updated, 'Mission status saved.');
        return;
      }
      default:
        throw new InputError('Open the current Guild Mission Control post for updated controls.');
    }
  }

  async function onModal(interaction: ModalSubmitInteraction, actor: Actor, board: Board, action: string, key: string, value?: string) {
    const field = (name: string) => interaction.fields.getTextInputValue(name);
    switch (action) {
      case 'draft-role': {
        dashboardSource(interaction, board);
        const draft = crewDraft(actor, key);
        if (!interaction.isFromMessage()) throw new InputError('Open the role form from Post Mission.');
        const selection = interaction.fields.getStringSelectValues('role')[0];
        const selectedRole = crewRoleOptions(draft.slots).find((option) => option.value === selection);
        if (!selectedRole) throw new InputError('Choose a crew role from the dropdown.');
        const name = selection === 'custom' ? boundedText(field('custom-role'), 'Crew role name', 1, 40) : selectedRole.label;
        const countInput = field('count').trim();
        const count = countInput === '0' ? 0 : parseCrewSize(countInput, 'Enter a seat count from 0 to 25. Use 0 to remove a role.');
        const slots = [...draft.slots];
        const normalized = normalizedRole(name);
        const index = slots.findIndex((slot) => normalizedRole(slot.name) === normalized);
        const existing = slots[index];
        if (existing) {
          if (count) slots[index] = { name: existing.name, count };
          else slots.splice(index, 1);
        } else if (count) {
          slots.push({ name, count });
        }
        await updateCrewDraft(interaction, key, draft, { capacity: draft.capacity, slots });
        return;
      }
      case 'new':
      case 'new-draft': {
        dashboardSource(interaction, board);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const category = categoryFrom(action === 'new-draft' ? value ?? '' : key);
        let crew: CrewPlan;
        if (action === 'new-draft') crew = crewDraft(actor, key);
        else if (value === undefined) crew = parseCrew(field('crew'));
        else crew = { capacity: parseCrewSize(value), slots: parseCrewRoles(crewLines(field('roles'))) };
        const mission = store.createMission(actor, board.forumId, {
          category,
          title: field('title'),
          description: field('description'),
          startsAt: parseStartsAt(field('starts')),
          rally: field('rally'),
          capacity: crew.capacity,
          slots: crew.slots,
        }, interaction.id);
        await confirmSaved(interaction, mission, 'Mission saved.');
        return;
      }
      case 'assistance': {
        const mission = missionSource(store, interaction, board, key);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const updated = store.requestAssistance(actor, mission.id, field('note'));
        await confirmSaved(interaction, updated, 'Assistance request saved.');
        return;
      }
      case 'save-profile': {
        dashboardSource(interaction, board);
        const profile = { handle: field('handle'), ships: field('ships'), roles: field('roles') };
        store.setProfile(actor.guildId, actor.userId, profile);
        await interaction.reply({ ...profileView(store.getProfile(actor.guildId, actor.userId)), flags: MessageFlags.Ephemeral });
        return;
      }
      default:
        throw new InputError('Open the current Guild Mission Control post for updated controls.');
    }
  }

  return async function onInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName !== 'gmc-setup') return;
      try {
        await setupBoard(interaction);
      } catch (error) {
        if (error instanceof DomainError) {
          await showError(interaction, error.message);
        } else {
          logger.error({ error: safeError(error), guildId: interaction.guildId }, 'Mission board setup failed');
          await showError(interaction, 'Setup failed. Check the bot permissions and retry /gmc-setup.');
        }
      }
      return;
    }
    if (!interaction.isButton() && !interaction.isStringSelectMenu() && !interaction.isModalSubmit()) return;
    if (!interaction.customId.startsWith(prefix)) return;
    const [action = '', ...args] = interaction.customId.slice(prefix.length).split(':');
    try {
      const actor = actorFor(interaction);
      const board = store.board(actor.guildId);
      if (!board) throw new InputError('Ask a server moderator to run /gmc-setup to configure the mission board.');
      if (interaction.isButton()) await onButton(interaction, actor, board, action, args);
      if (interaction.isStringSelectMenu()) await onSelect(interaction, actor, board, action, args[0] ?? '');
      if (interaction.isModalSubmit()) await onModal(interaction, actor, board, action, args[0] ?? '', args[1]);
    } catch (error) {
      if (error instanceof DomainError || error instanceof InputError) {
        await showError(interaction, error.message);
      } else {
        logger.error({ error: safeError(error), guildId: interaction.guildId, action }, 'Mission control interaction failed');
        await showError(interaction, 'Guild Mission Control could not complete that action. Try again from the mission board.');
      }
    }
  };
}
