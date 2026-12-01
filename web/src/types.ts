// Shapes returned by the portal API (src/portal). Keep in step with src/portal/dto.ts.

export type Status = 'open' | 'in_progress' | 'completed' | 'cancelled';

export interface Person {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface SeatGroup {
  role: string | null;
  label: string;
  count: number;
  taken: number;
}

export interface SeatOption extends SeatGroup {
  available: number;
  mine: boolean;
}

export interface MissionSummary {
  id: string;
  category: string;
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

export interface MissionDetail extends MissionSummary {
  description: string;
  crew: (Person & { role: string | null })[];
  viewer: {
    isLead: boolean;
    isCrew: boolean;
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

export interface Session {
  signedIn: boolean;
  access?: boolean;
  viewer?: Person & { member: boolean; moderator: boolean; operator: boolean };
  board?: { configured: boolean; forumUrl: string | null };
  categories?: string[];
}

export interface MissionList {
  items: MissionSummary[];
  hasMore: boolean;
  offset: number;
  alerts: { mission: MissionSummary; note: string | null; at: string; who: Person | null }[];
}

export interface Saved {
  mission: MissionDetail;
  notice: string;
}

export interface Profile {
  handle: string;
  ships: string;
  roles: string;
}

export interface Preferences {
  newMissions: boolean;
  missionUpdates: boolean;
  assistance: boolean;
}

export interface SyncInfo {
  revision: number;
  syncedRevision: number;
  hasThread: boolean;
  pending: boolean;
  attempts: number;
  retryAt: string | null;
  error: string | null;
}

export interface SyncItem extends SyncInfo {
  id: string;
  title: string;
  status: Status;
  category?: string;
}

export interface Outbox {
  total: number;
  newMissions: number;
  missionUpdates: number;
  assistance: number;
  retrying: number;
  oldestDue: string | null;
}

export interface OptIns {
  newMissions: number;
  missionUpdates: number;
  assistance: number;
}

export interface Overview {
  health: { discord: boolean; command: boolean; database: boolean; board: boolean };
  counts: { open: number; inProgress: number; assistance: number; unsynced: number; closedRecently: number; queuedMessages: number };
  sync: SyncItem[];
  outbox: Outbox;
  optIns: OptIns;
  recent: (EventView & { missionId: string; title: string })[];
}

export interface ConsoleList {
  items: (MissionSummary & { sync: SyncInfo })[];
  hasMore: boolean;
  offset: number;
}

export interface ConsoleMission {
  mission: MissionDetail;
  currentBoard: boolean;
  sync: SyncInfo;
  events: EventView[];
  moreEvents: boolean;
}

export interface BoardCheck {
  configured: boolean;
  forum: { id: string; name: string; url: string } | null;
  controlPost: { url: string; pinned: boolean } | null;
  missingTags: string[];
  missingPermissions: string[];
  problems: string[];
}

export interface BackupFile {
  name: string;
  kind: string;
  size: number;
  createdAt: string;
}
