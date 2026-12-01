import { canTransition, isActive, type Mission, type MissionEvent, type Status } from '../domain.js';
import type { Access, Person } from './directory.js';

export const statusLabels: Record<Status, string> = {
  open: 'Recruiting',
  in_progress: 'In Progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

const eventLabels: Record<string, string> = {
  created: 'Posted mission',
  joined: 'Joined crew',
  left: 'Left crew',
  role_changed: 'Changed crew seat',
  status: 'Updated mission status',
  assistance: 'Requested assistance',
};

export interface SeatGroup {
  /** Role name, or null for general seats. */
  role: string | null;
  label: string;
  count: number;
  taken: number;
}

export interface MissionSummary {
  id: string;
  category: Mission['category'];
  title: string;
  status: Status;
  statusLabel: string;
  startsAt: string | null;
  rally: string;
  capacity: number;
  filled: number;
  seats: SeatGroup[];
  lead: Person;
  assistance: string | null;
  published: boolean;
  threadUrl: string | null;
  createdAt: string;
  updatedAt: string;
  relation: 'lead' | 'crew' | 'former' | null;
}

export interface SeatOption extends SeatGroup {
  available: number;
  mine: boolean;
}

export interface MissionDetail extends MissionSummary {
  description: string;
  crew: (Person & { role: string | null })[];
  viewer: {
    isLead: boolean;
    isCrew: boolean;
    /** The viewer's reserved role, or null for a general seat or no seat. */
    seat: string | null;
    canJoin: boolean;
    canLeave: boolean;
    canAssist: boolean;
    canManage: boolean;
    nextStatuses: { status: Status; label: string }[];
    seatOptions: SeatOption[];
  };
}

export interface EventView {
  kind: string;
  label: string;
  detail: string;
  at: string;
  who: Person;
}

export function threadUrl(mission: Mission): string | null {
  return mission.threadId ? `https://discord.com/channels/${mission.guildId}/${mission.threadId}` : null;
}

export function seatGroups(mission: Mission): SeatGroup[] {
  const reserved = mission.slots.reduce((sum, slot) => sum + slot.count, 0);
  const groups: SeatGroup[] = mission.slots.map((slot) => ({
    role: slot.name,
    label: slot.name,
    count: slot.count,
    taken: mission.roster.filter((member) => member.role === slot.name).length,
  }));
  const general = mission.capacity - reserved;
  if (general > 0) {
    groups.push({
      role: null,
      label: 'General',
      count: general,
      taken: mission.roster.filter((member) => member.role === null).length,
    });
  }
  return groups;
}

export function unknownPerson(id: string): Person {
  return { id, name: 'Unknown member', avatarUrl: null };
}

export function summary(mission: Mission, people: Map<string, Person>, viewerId: string): MissionSummary {
  const relation = mission.ownerId === viewerId ? 'lead'
    : mission.roster.some((member) => member.userId === viewerId) ? 'crew' : null;
  return {
    id: mission.id,
    category: mission.category,
    title: mission.title,
    status: mission.status,
    statusLabel: statusLabels[mission.status],
    startsAt: mission.startsAt,
    rally: mission.rally,
    capacity: mission.capacity,
    filled: mission.roster.length,
    seats: seatGroups(mission),
    lead: people.get(mission.ownerId) ?? unknownPerson(mission.ownerId),
    assistance: isActive(mission.status) ? mission.assistance : null,
    published: Boolean(mission.threadId) && mission.syncedRevision === mission.revision,
    threadUrl: threadUrl(mission),
    createdAt: mission.createdAt,
    updatedAt: mission.updatedAt,
    relation,
  };
}

const nextOptions: Status[] = ['in_progress', 'completed', 'cancelled'];
const actionLabels: Record<Status, string> = {
  open: 'Reopen',
  in_progress: 'Start mission',
  completed: 'Complete mission',
  cancelled: 'Cancel mission',
};

export function detail(mission: Mission, people: Map<string, Person>, viewerId: string, access: Access): MissionDetail {
  const base = summary(mission, people, viewerId);
  const active = isActive(mission.status);
  const isLead = mission.ownerId === viewerId;
  const member = mission.roster.find((entry) => entry.userId === viewerId);
  const seatOptions: SeatOption[] = base.seats.map((group) => ({
    ...group,
    available: Math.max(0, group.count - group.taken),
    mine: Boolean(member) && member?.role === group.role,
  }));
  const canManage = active && (isLead || access.moderator);
  return {
    ...base,
    description: mission.description,
    assistance: mission.assistance,
    crew: mission.roster.map((entry) => ({ ...(people.get(entry.userId) ?? unknownPerson(entry.userId)), role: entry.role })),
    viewer: {
      isLead,
      isCrew: Boolean(member),
      seat: member?.role ?? null,
      canJoin: mission.status === 'open' && !isLead && seatOptions.some((option) => option.available > 0 || option.mine),
      canLeave: active && Boolean(member),
      canAssist: active && (isLead || Boolean(member)),
      canManage,
      nextStatuses: canManage
        ? nextOptions.filter((status) => canTransition(mission.status, status)).map((status) => ({ status, label: actionLabels[status] }))
        : [],
      seatOptions,
    },
  };
}

export function eventView(event: MissionEvent, people: Map<string, Person>): EventView {
  const label = Object.hasOwn(eventLabels, event.kind) ? eventLabels[event.kind] ?? 'Updated mission' : 'Updated mission';
  const detailText = event.kind === 'status' && Object.hasOwn(statusLabels, event.detail)
    ? statusLabels[event.detail as Status]
    : event.detail;
  return {
    kind: event.kind,
    label,
    detail: detailText,
    at: event.at,
    who: people.get(event.userId) ?? unknownPerson(event.userId),
  };
}
