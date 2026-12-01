export const CATEGORIES = [
  'Combat',
  'Security',
  'Logistics',
  'Mining',
  'Salvage',
  'Medical',
  'Exploration',
  'Crew Recruitment',
  'Construction',
  'Training',
  'Social',
] as const;

export type Category = (typeof CATEGORIES)[number];
export type Status = 'open' | 'in_progress' | 'completed' | 'cancelled';

export interface MissionInput {
  category: Category;
  title: string;
  description: string;
  startsAt: string | null;
  rally: string;
  capacity: number;
  slots: { name: string; count: number }[];
}

export interface Mission extends MissionInput {
  id: string;
  guildId: string;
  ownerId: string;
  status: Status;
  threadId: string | null;
  forumId: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  syncedRevision: number;
  assistance: string | null;
  roster: { userId: string; role: string | null }[];
}

export interface Actor {
  guildId: string;
  userId: string;
  manage?: boolean;
}

export interface Preferences {
  newMissions: boolean;
  missionUpdates: boolean;
  assistance: boolean;
}

export interface Profile {
  handle: string;
  ships: string;
  roles: string;
}

export interface Board {
  guildId: string;
  forumId: string;
  controlThreadId: string;
  controlMessageId: string;
}

export interface MissionEvent {
  kind: string;
  userId: string;
  detail: string;
  at: string;
}

export interface MissionQuery {
  view: 'active' | 'mine' | 'history';
  userId: string;
  category?: Category;
  limit: number;
  offset: number;
}

export type NotificationKind = keyof Preferences;

export interface PendingNotification {
  id: string;
  guildId: string;
  missionId: string;
  userId: string;
  kind: NotificationKind;
  detail: string;
  attempts: number;
}

export class DomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DomainError';
  }
}

const transitions: Record<Status, readonly Status[]> = {
  open: ['in_progress', 'completed', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function canTransition(from: Status, to: Status): boolean {
  return transitions[from].includes(to);
}

export function isActive(status: Status): boolean {
  return status === 'open' || status === 'in_progress';
}

export function missionInput(input: MissionInput): MissionInput {
  if (!CATEGORIES.includes(input.category)) throw new DomainError('Choose a mission category.');
  const title = boundedText(input.title, 'Mission title', 3, 90);
  const description = boundedText(input.description, 'Mission description', 1, 1000);
  const rally = boundedText(input.rally, 'Rally point', 0, 150);
  if (!Number.isInteger(input.capacity) || input.capacity < 1 || input.capacity > 25) {
    throw new DomainError('Enter a crew capacity from 1 to 25.');
  }
  if (input.slots.length > 10) throw new DomainError('Enter up to 10 named crew roles.');
  const roleNames = new Set<string>();
  let reserved = 0;
  const slots = input.slots.map(({ name, count }) => {
    const role = boundedText(name, 'Crew role name', 1, 40);
    const normalized = normalizedRole(role);
    if (roleNames.has(normalized)) throw new DomainError('Use a different name for each crew role.');
    if (!Number.isInteger(count) || count < 1 || count > input.capacity) {
      throw new DomainError('Each crew role needs at least one seat within the crew capacity.');
    }
    roleNames.add(normalized);
    reserved += count;
    return { name: role, count };
  });
  if (reserved > input.capacity) throw new DomainError('Reserved seats exceed the crew capacity.');

  let startsAt = null;
  if (input.startsAt !== null) {
    const timestamp = Date.parse(input.startsAt);
    if (!Number.isFinite(timestamp)) throw new DomainError('Enter a valid mission start time.');
    startsAt = new Date(timestamp).toISOString();
  }
  return { category: input.category, title, description, startsAt, rally, capacity: input.capacity, slots };
}

export function normalizedRole(role: string): string {
  return role.trim().normalize('NFKC').toLowerCase();
}

export function boundedText(value: string, label: string, minimum: number, maximum: number): string {
  const text = value.trim();
  if (text.length < minimum || text.length > maximum || text.includes('\0')) {
    throw new DomainError(`${label} must use ${minimum ? `${minimum}–${maximum}` : `at most ${maximum}`} characters.`);
  }
  return text;
}
