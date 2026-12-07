import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  channelLink,
  escapeMarkdown,
  type APISelectMenuOption,
} from 'discord.js';
import { CATEGORIES, isActive, normalizedRole, type Category, type Mission, type MissionEvent, type MissionInput, type Preferences, type Profile, type Status } from '../domain.js';

export const prefix = 'gmc:';
export const allowedMentions = { parse: [] };
const accentColor = 0x5ed3da;

export type MissionMessage = {
  content?: string;
  embeds: EmbedBuilder[];
  components: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[];
  allowedMentions: typeof allowedMentions;
};

function button(action: string, label: string, style = ButtonStyle.Secondary): ButtonBuilder {
  return new ButtonBuilder().setCustomId(`${prefix}${action}`).setLabel(label).setStyle(style);
}

function buttonRow(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

function selectRow(action: string, placeholder: string, options: APISelectMenuOption[]) {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder().setCustomId(`${prefix}${action}`).setPlaceholder(placeholder).addOptions(options),
  );
}

function embed(title: string, description?: string): EmbedBuilder {
  const result = new EmbedBuilder().setColor(accentColor).setTitle(title);
  if (description) result.setDescription(description);
  return result;
}

export function dashboardMessage(portalOrigin?: string): MissionMessage {
  const account = buttonRow(
    button('preferences', 'Notification Preferences'),
    button('profile', 'Player Profile'),
    button('help', 'Help and Instructions'),
  );
  if (portalOrigin?.startsWith('https://')) {
    account.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open Web Portal').setURL(portalOrigin));
  }
  return {
    embeds: [embed('Guild Mission Control', 'Post a mission, find a crew, or respond to a request for assistance.')
      .setFooter({ text: 'GMC mission control' })],
    components: [
      buttonRow(
        button('post', 'Post Mission', ButtonStyle.Primary),
        button('browse', 'Browse Missions'),
        button('mine', 'My Missions'),
        button('history', 'Mission History'),
      ),
      account,
    ],
    allowedMentions,
  };
}

function inputLabel(
  id: string,
  label: string,
  maxLength: number,
  { multiline = false, required = false, value = '', description = '' } = {},
): LabelBuilder {
  const field = new TextInputBuilder().setCustomId(id).setStyle(multiline ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(maxLength).setRequired(required);
  if (value) field.setValue(value);
  const result = new LabelBuilder().setLabel(label).setTextInputComponent(field);
  if (description) result.setDescription(description);
  return result;
}

function modal(id: string, title: string, ...labels: LabelBuilder[]): ModalBuilder {
  return new ModalBuilder().setCustomId(`${prefix}${id}`).setTitle(title).addLabelComponents(labels);
}

export function truncate(text: string, size: number): string {
  if (text.length <= size) return text;
  const clipped = text.slice(0, size - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${clipped}…`;
}

function safeText(value: string, size: number): string {
  return truncate(escapeMarkdown(value), size);
}

const statusLabels: Record<Status, string> = {
  open: 'Recruiting',
  in_progress: 'In Progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
export const missionPageSize = 8;
export const activityPageSize = 10;
export type MissionView = 'active' | 'mine' | 'history';

export function optionCategory(value: string): Category | undefined {
  return CATEGORIES.find((category) => category === value);
}

function categoryOptions(selected?: Category): APISelectMenuOption[] {
  return CATEGORIES.map((category) => ({ label: category, value: category, default: category === selected }));
}

function privateView(embedItem: EmbedBuilder, ...components: MissionMessage['components']): MissionMessage {
  return { embeds: [embedItem], components, allowedMentions };
}

export const defaultCrewSize = 4;

function crewSizeOptions(capacity: number): APISelectMenuOption[] {
  return Array.from({ length: 25 }, (_, index) => {
    const seats = index + 1;
    return { label: `${seats} ${seats === 1 ? 'seat' : 'seats'}`, value: String(seats), default: seats === capacity };
  });
}

export function categoryPicker(capacity = defaultCrewSize): MissionMessage {
  return privateView(embed('Post Mission', 'Choose the total crew size, then pick a mission category. The mission lead has a separate seat.'),
    selectRow('new-size', 'Total crew size', crewSizeOptions(capacity)),
    selectRow(`new-category:${capacity}`, 'Select a mission category', categoryOptions()));
}

function missionFields(): LabelBuilder[] {
  return [
    inputLabel('title', 'Mission title', 90, { required: true }),
    inputLabel('description', 'Mission briefing', 1000, { required: true, multiline: true }),
    inputLabel('starts', 'Start time (optional)', 32, { description: 'Use 2027-01-15 20:00 UTC or 2027-01-15T15:00-05:00. Leave blank for unscheduled missions.' }),
    inputLabel('rally', 'In-game rally point (optional)', 150),
  ];
}

export function postModal(category: Category, capacity: number): ModalBuilder {
  return modal(`new:${category}:${capacity}`, `Post ${category} Mission`, ...missionFields(),
    inputLabel('roles', 'Open crew roles (optional)', 500, {
      multiline: true,
      description: `${capacity} open ${capacity === 1 ? 'seat' : 'seats'}. One role per line, like Coordinator, 1. Blank means General Crew.`,
    }),
  );
}

const crewRoleNames = [
  'Coordinator', 'Support', 'Scout', 'Medic', 'Engineer', 'Security', 'Logistics',
  'Guide', 'Builder', 'Trainer',
];

export function crewSetup(draftId: string, capacity: number, slots: MissionInput['slots']): MissionMessage {
  const reserved = slots.reduce((sum, { count }) => sum + count, 0);
  const allocations = slots.map(({ name, count }) => `${safeText(name, 80)} · ${count}`);
  allocations.push(`General Crew · ${capacity - reserved}`);
  const card = embed('Post Mission', 'Choose your total crew size, add any roles, then pick a mission category. The mission lead has a separate seat.')
    .addFields({ name: 'Crew seats', value: allocations.join('\n') });
  return privateView(card,
    selectRow(`draft-size:${draftId}`, 'Total crew size', crewSizeOptions(capacity)),
    buttonRow(button(`draft-role:${draftId}`, 'Add or Edit Crew Role')),
    selectRow(`draft-category:${draftId}`, 'Select a mission category', categoryOptions()));
}

export function crewRoleOptions(slots: MissionInput['slots']): APISelectMenuOption[] {
  const options = new Map<string, APISelectMenuOption>(crewRoleNames.map((name) => [
    normalizedRole(name), { label: name, value: `role:${name}` },
  ]));
  for (const { name, count } of slots) {
    options.set(normalizedRole(name), {
      label: name, value: `role:${name}`, description: `${count} ${count === 1 ? 'seat' : 'seats'} reserved`,
    });
  }
  return [...options.values(), { label: 'Custom role', value: 'custom', description: 'Enter a role name below.' }];
}

export function crewRoleModal(draftId: string, slots: MissionInput['slots']): ModalBuilder {
  return modal(`draft-role:${draftId}`, 'Add or Edit Crew Role',
    new LabelBuilder().setLabel('Crew role').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('role').setPlaceholder('Select a crew role').setRequired(true)
        .addOptions(crewRoleOptions(slots)),
    ),
    inputLabel('count', 'Seats for this role', 2, { required: true, description: 'Enter a whole number. Enter 0 to remove the role.' }),
    inputLabel('custom-role', 'Custom role name', 40, { description: 'Enter a name when you select Custom role.' }),
  );
}

export function draftedPostModal(category: Category, draftId: string): ModalBuilder {
  return modal(`new-draft:${draftId}:${category}`, `Post ${category} Mission`, ...missionFields());
}

export function missionUrl(mission: Mission): string | null {
  return mission.threadId ? channelLink(mission.threadId, mission.guildId) : null;
}

function missionTime(date: string): string {
  return `<t:${Math.floor(Date.parse(date) / 1000)}:f>`;
}

function missionComponent(action: string, mission: Mission, label: string, style?: ButtonStyle): ButtonBuilder {
  return button(`${action}:${mission.id}`, label, style);
}

function roleSeatCounts(mission: Mission) {
  const named = mission.slots.map((slot) => ({
    ...slot,
    taken: mission.roster.filter((member) => member.role === slot.name).length,
  }));
  const general = {
    name: 'General',
    count: mission.capacity - mission.slots.reduce((sum, slot) => sum + slot.count, 0),
    taken: mission.roster.filter((member) => member.role === null).length,
  };
  return { named, general };
}

function missionCard(mission: Mission): EmbedBuilder {
  const card = embed(safeText(mission.title, 180), safeText(mission.description, 2000))
    .setFooter({ text: `GMC mission ${mission.id}` })
    .setTimestamp(new Date(mission.createdAt))
    .addFields(
      { name: 'Category', value: mission.category, inline: true },
      { name: 'Status', value: statusLabels[mission.status], inline: true },
      { name: 'Mission lead', value: `<@${mission.ownerId}>`, inline: true },
      { name: 'Start time', value: mission.startsAt ? missionTime(mission.startsAt) : 'Unscheduled', inline: true },
      { name: 'Rally point', value: mission.rally ? safeText(mission.rally, 300) : 'Set in the thread', inline: true },
      { name: 'Crew seats filled', value: `${mission.roster.length} of ${mission.capacity}`, inline: true },
    );

  if (mission.assistance) card.addFields({
    name: isActive(mission.status) ? 'Assistance requested' : 'Last assistance request',
    value: safeText(mission.assistance, 900),
  });
  const { named, general } = roleSeatCounts(mission);
  if (named.length) {
    const slots = [...named, general].filter((slot) => slot.count > 0)
      .map((slot) => `${safeText(slot.name, 44)} · ${slot.taken}/${slot.count}`);
    card.addFields({ name: 'Crew roles', value: slots.join('\n') });
  }
  for (let start = 0; start < mission.roster.length; start += 10) {
    const value = mission.roster.slice(start, start + 10).map(({ userId, role }) =>
      `<@${userId}>${role ? ` · ${safeText(role, 50)}` : ''}`).join('\n');
    card.addFields({ name: start === 0 ? 'Crew roster' : 'Crew roster continued', value });
  }
  return card;
}

export function missionMessage(mission: Mission): MissionMessage {
  const controls: ButtonBuilder[] = [];
  const openSeats = Math.max(0, mission.capacity - mission.roster.length);
  if (mission.status === 'open') {
    const joinLabel = mission.slots.length ? 'Choose Crew Role' : 'Join Crew';
    controls.push(missionComponent('join', mission, joinLabel, ButtonStyle.Success)
      .setDisabled(mission.roster.length >= mission.capacity));
  }
  if (isActive(mission.status)) controls.push(
    missionComponent('leave', mission, 'Leave Crew'),
    missionComponent('assist', mission, 'Request Assistance'),
    missionComponent('manage', mission, 'Manage Mission'),
  );
  controls.push(missionComponent('log', mission, 'Activity Log'));
  const availability = mission.status === 'open'
    ? `${openSeats} open crew ${openSeats === 1 ? 'seat' : 'seats'}`
    : statusLabels[mission.status];
  const briefing = safeText(mission.description.replace(/\s+/g, ' '), 120);
  return {
    ...privateView(missionCard(mission), buttonRow(...controls)),
    content: `${availability} · ${briefing}`,
  };
}

export function missionDetails(mission: Mission): MissionMessage {
  const controls = [missionComponent('log-board', mission, 'Activity Log')];
  const url = missionUrl(mission);
  if (url) controls.push(new ButtonBuilder().setLabel('Open Forum Post').setStyle(ButtonStyle.Link).setURL(url));
  return privateView(missionCard(mission), buttonRow(...controls));
}

export function crewPicker(mission: Mission, userId: string): MissionMessage | null {
  const { named, general } = roleSeatCounts(mission);
  const member = mission.roster.find((entry) => entry.userId === userId);
  const options: APISelectMenuOption[] = named.flatMap((slot, index) => {
    const alreadySelected = member?.role === slot.name;
    return slot.count > slot.taken || alreadySelected ? [{
      label: slot.name, value: String(index),
      description: alreadySelected ? 'Your current seat' : `${slot.count - slot.taken} available`,
    }] : [];
  });
  const hasGeneralSeat = member?.role === null;
  if (general.count > general.taken || hasGeneralSeat) {
    options.push({ label: 'General Crew', value: 'general',
      description: hasGeneralSeat ? 'Your current seat' : `${general.count - general.taken} available` });
  }
  return options.length ? privateView(embed('Choose a crew seat', safeText(mission.title, 180)),
    selectRow(`seat:${mission.id}`, 'Select a crew role', options)) : null;
}

export function statusPicker(mission: Mission): MissionMessage {
  const options: APISelectMenuOption[] = [
    { label: 'Complete Mission', value: 'completed' },
    { label: 'Cancel Mission', value: 'cancelled' },
  ];
  if (mission.status === 'open') options.unshift({ label: 'Start Mission', value: 'in_progress' });
  return privateView(embed('Manage Mission', `Update recruitment or close ${safeText(mission.title, 180)}.`),
    selectRow(`status:${mission.id}`, 'Select the next mission status', options));
}

export function assistanceModal(mission: Mission): ModalBuilder {
  return modal(`assistance:${mission.id}`, 'Request Mission Assistance',
    inputLabel('note', 'What help do you need?', 500, { required: true, multiline: true }));
}

const viewTitles: Record<MissionView, string> = {
  active: 'Browse Missions',
  mine: 'My Missions',
  history: 'Mission History',
};
const emptyViews: Record<MissionView, string> = {
  active: 'No active missions match this filter.',
  mine: 'Missions you lead and crews you are listed on will appear here.',
  history: 'Completed and cancelled missions will appear here.',
};

export function missionList(view: MissionView, items: Mission[], offset: number, category?: Category): MissionMessage {
  const visible = items.slice(0, missionPageSize);
  const rows = visible.map((mission) => {
    const url = missionUrl(mission);
    const title = safeText(mission.title, 100);
    const forumInfo = isActive(mission.status) ? 'Publishing to the forum' : 'Forum post unavailable';
    const heading = url ? `[${title}](${url})` : `${title} · ${forumInfo}`;
    const when = mission.startsAt ? ` · ${missionTime(mission.startsAt)}` : '';
    const assistance = mission.assistance && isActive(mission.status) ? ' · Assistance requested' : '';
    return `${heading}\n${mission.category} · ${statusLabels[mission.status]} · ${mission.roster.length}/${mission.capacity} crew${when}${assistance}`;
  });
  const card = embed(viewTitles[view], rows.length ? rows.join('\n\n') : emptyViews[view])
    .setFooter({ text: `Page ${offset / missionPageSize + 1}` });
  const result = privateView(card);
  if (view === 'active') result.components.push(selectRow('filter', 'Filter by mission category', [
    { label: 'All Categories', value: 'all', default: !category }, ...categoryOptions(category),
  ]));
  if (visible.length) result.components.push(selectRow('details', 'Select a mission to view details', visible.map((mission) => ({
    label: truncate(mission.title.replace(/\s+/g, ' '), 100), value: mission.id,
    description: `${mission.category} · ${statusLabels[mission.status]}`,
  }))));
  if (offset || items.length > missionPageSize) {
    result.components.push(buttonRow(
      button(`page:${view}:${Math.max(0, offset - missionPageSize)}:${category ?? 'all'}`, 'Previous').setDisabled(offset === 0),
      button(`page:${view}:${offset + missionPageSize}:${category ?? 'all'}`, 'Next').setDisabled(items.length <= missionPageSize),
    ));
  }
  return result;
}

const preferenceLabels = {
  newMissions: 'New missions',
  missionUpdates: 'Updates on your missions',
  assistance: 'Requests for assistance',
} satisfies Record<keyof Preferences, string>;

export function preferenceKey(key: string): keyof Preferences | undefined {
  return (Object.keys(preferenceLabels) as (keyof Preferences)[]).find((item) => item === key);
}

export function preferencesView(preferences: Preferences): MissionMessage {
  const keys = Object.keys(preferenceLabels) as (keyof Preferences)[];
  const card = embed('Notification Preferences', 'Choose which updates Guild Mission Control sends you by direct message.')
    .addFields(keys.map((key) => ({ name: preferenceLabels[key], value: preferences[key] ? 'On' : 'Off' })));
  return privateView(card, buttonRow(...keys.map((key) => button(`preference:${key}:${preferences[key] ? 'off' : 'on'}`,
    `${preferences[key] ? 'Disable' : 'Enable'} ${preferenceLabels[key].toLowerCase()}`))));
}

export function profileView(profile: Profile | null): MissionMessage {
  const card = embed('Player Profile', 'Record your player handle, equipment, and preferred roles. Your profile is shown here privately.');
  if (profile) card.addFields(
    { name: 'Player handle', value: safeText(profile.handle, 100) },
    { name: 'Equipment', value: profile.ships ? safeText(profile.ships, 500) : 'None listed' },
    { name: 'Preferred roles', value: profile.roles ? safeText(profile.roles, 500) : 'None listed' },
  );
  return privateView(card, buttonRow(button('edit-profile', profile ? 'Edit Profile' : 'Create Profile', ButtonStyle.Primary)));
}

export function profileModal(profile: Profile | null): ModalBuilder {
  return modal('save-profile', 'Player Profile',
    inputLabel('handle', 'Player handle', 50, { required: true, value: profile?.handle }),
    inputLabel('ships', 'Equipment (optional)', 250, { multiline: true, value: profile?.ships }),
    inputLabel('roles', 'Preferred roles (optional)', 250, { multiline: true, value: profile?.roles }),
  );
}

const eventLabels: Record<string, string> = {
  created: 'Posted mission',
  joined: 'Joined crew',
  left: 'Left crew',
  role_changed: 'Changed crew seat',
  status: 'Updated mission status',
  assistance: 'Requested assistance',
};

export function activityView(mission: Mission, events: MissionEvent[], offset: number, fromDashboard: boolean): MissionMessage {
  const rows = events.slice(0, activityPageSize).map((event) => {
    const label = Object.hasOwn(eventLabels, event.kind) ? eventLabels[event.kind] : 'Updated mission';
    const detail = event.kind === 'status' && Object.hasOwn(statusLabels, event.detail)
      ? statusLabels[event.detail as Status]
      : event.detail;
    const heading = `${missionTime(event.at)} · <@${event.userId}> · ${label}`;
    return detail ? `${heading}\n${safeText(detail, 300)}` : heading;
  });
  const card = embed('Mission Activity Log', [safeText(mission.title, 180), ...rows].join('\n\n'))
    .setFooter({ text: `Page ${offset / activityPageSize + 1}` });
  const pageId = `${fromDashboard ? 'log-board-page' : 'log-page'}:${mission.id}`;
  return offset || events.length > activityPageSize ? privateView(card, buttonRow(
    button(`${pageId}:${Math.max(0, offset - activityPageSize)}`, 'Newer').setDisabled(offset === 0),
    button(`${pageId}:${offset + activityPageSize}`, 'Older').setDisabled(events.length <= activityPageSize),
  )) : privateView(card);
}

export function helpView(): MissionMessage {
  return privateView(embed('Help and Instructions').addFields(
    { name: 'Post and recruit', value: 'Choose **Total crew size** (1–25). Use **Add or Edit Crew Role** to select a role and type its seat count. Repeat to add more roles. Select a role and enter `0` to remove it. Unreserved seats stay open to General Crew. Pick a category when your crew is ready. The mission lead has a separate seat.' },
    { name: 'Find and join a mission', value: 'Open a mission post and select **Choose Crew Role** or **Join Crew**. Pick an available seat. Use **Leave Crew** if your plans change.' },
    { name: 'Coordinate and close', value: 'Crew members can request in-game help. The mission lead or a moderator can start, complete, or cancel the mission. Open Activity Log to review changes.' },
    { name: 'Manage your account', value: 'Use My Missions and Mission History to find previous posts. Set your profile details in Player Profile and opt in to Discord DMs in Notification Preferences.' },
  ));
}
