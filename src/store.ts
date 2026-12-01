import { randomUUID } from 'node:crypto';
import { chmodSync, constants, mkdirSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { copyFile, link } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import {
  CATEGORIES,
  DomainError,
  boundedText,
  canTransition,
  isActive,
  missionInput,
  normalizedRole,
  type Actor,
  type Board,
  type Category,
  type Mission,
  type MissionEvent,
  type MissionInput,
  type MissionQuery,
  type NotificationKind,
  type PendingNotification,
  type Preferences,
  type Profile,
  type Status,
} from './domain.js';

// Keep this schema valid in both SQLite and PostgreSQL for the data export.
const schema = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS guild_boards (
  guild_id TEXT PRIMARY KEY,
  forum_id TEXT NOT NULL UNIQUE,
  control_thread_id TEXT NOT NULL UNIQUE,
  control_message_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS missions (
  guild_id TEXT NOT NULL,
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (${CATEGORIES.map((category) => `'${category}'`).join(', ')})),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  starts_at TEXT,
  rally TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 25),
  status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'completed', 'cancelled')),
  thread_id TEXT UNIQUE,
  forum_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  synced_revision INTEGER NOT NULL CHECK (synced_revision BETWEEN 0 AND revision),
  assistance TEXT,
  PRIMARY KEY (guild_id, id)
);
CREATE INDEX IF NOT EXISTS missions_guild_status_idx ON missions(guild_id, status, updated_at, id);
CREATE INDEX IF NOT EXISTS missions_guild_created_idx ON missions(guild_id, created_at, id);
CREATE INDEX IF NOT EXISTS missions_owner_idx ON missions(guild_id, owner_id, updated_at, id);
CREATE INDEX IF NOT EXISTS missions_pending_idx ON missions (updated_at, id)
  WHERE thread_id IS NULL OR synced_revision < revision;
CREATE TABLE IF NOT EXISTS mission_slots (
  guild_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  name TEXT NOT NULL,
  seats INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 25),
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9),
  PRIMARY KEY (guild_id, mission_id, name),
  UNIQUE (guild_id, mission_id, position),
  FOREIGN KEY (guild_id, mission_id) REFERENCES missions(guild_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mission_roster (
  guild_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, mission_id, user_id),
  FOREIGN KEY (guild_id, mission_id) REFERENCES missions(guild_id, id) ON DELETE CASCADE,
  FOREIGN KEY (guild_id, mission_id, role) REFERENCES mission_slots(guild_id, mission_id, name)
);
CREATE INDEX IF NOT EXISTS mission_roster_user_idx ON mission_roster(guild_id, user_id, mission_id);
CREATE TABLE IF NOT EXISTS mission_events (
  guild_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  user_id TEXT NOT NULL,
  detail TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (guild_id, mission_id, revision),
  FOREIGN KEY (guild_id, mission_id) REFERENCES missions(guild_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mission_events_joined_idx ON mission_events(guild_id, user_id, mission_id) WHERE kind = 'joined';
CREATE TABLE IF NOT EXISTS preferences (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  new_missions INTEGER NOT NULL CHECK (new_missions IN (0, 1)),
  mission_updates INTEGER NOT NULL CHECK (mission_updates IN (0, 1)),
  assistance INTEGER NOT NULL CHECK (assistance IN (0, 1)),
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS player_profiles (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  ships TEXT NOT NULL,
  roles TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS notification_outbox (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('newMissions', 'missionUpdates', 'assistance')),
  detail TEXT NOT NULL,
  available_at TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  FOREIGN KEY (guild_id, mission_id) REFERENCES missions(guild_id, id) ON DELETE CASCADE,
  FOREIGN KEY (guild_id, user_id) REFERENCES preferences(guild_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS notification_due_idx ON notification_outbox(available_at, id);
CREATE INDEX IF NOT EXISTS notification_recipient_idx ON notification_outbox(guild_id, user_id, kind);
`;

const migrations = [
  schema,
  // Reconcile completed posts so the worker can archive missions from older releases.
  `UPDATE missions SET synced_revision = revision - 1
    WHERE status = 'completed' AND thread_id IS NOT NULL AND synced_revision = revision`,
];
const VERSION = migrations.length;

const missionColumns = `id, guild_id AS "guildId", owner_id AS "ownerId", category, title, description,
  starts_at AS "startsAt", rally, capacity, status, thread_id AS "threadId", forum_id AS "forumId",
  created_at AS "createdAt", updated_at AS "updatedAt", revision, synced_revision AS "syncedRevision", assistance`;

type MissionRow = Omit<Mission, 'roster' | 'slots'>;

export interface MissionCounts {
  open: number;
  inProgress: number;
  assistance: number;
  unsynced: number;
  closedRecently: number;
}

export interface ConsoleQuery {
  view: 'active' | 'attention' | 'history';
  forumId?: string;
  category?: Category;
  search?: string;
  limit: number;
  offset: number;
}

export interface MemberMissionQuery extends MissionQuery {
  forumId?: string;
  status?: 'open' | 'in_progress';
  hasSpace?: boolean;
}

export interface RecentEvent extends MissionEvent {
  missionId: string;
  title: string;
}

export interface OutboxSummary {
  total: number;
  newMissions: number;
  missionUpdates: number;
  assistance: number;
  retrying: number;
  oldestDue: string | null;
}

const preferenceColumns: Record<NotificationKind, string> = {
  newMissions: 'new_missions',
  missionUpdates: 'mission_updates',
  assistance: 'assistance',
};

const exportTables = [
  'schema_migrations', 'guild_boards', 'missions', 'mission_slots', 'mission_roster', 'mission_events',
  'preferences', 'player_profiles', 'notification_outbox',
];

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.transaction(() => {
        this.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
        const installed = Number(this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version);
        if (installed > VERSION) throw new Error('The SQLite database requires a newer version of Guild Mission Control.');
        const record = this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        for (const [index, migration] of migrations.entries()) {
          const version = index + 1;
          if (version <= installed) continue;
          this.db.exec(migration);
          record.run(version, now());
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  ping(): boolean {
    try {
      return this.db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(VERSION) !== undefined;
    } catch {
      return false;
    }
  }

  /** Web operators may export this database only when it contains data from their guild alone. */
  hasOtherGuildData(guildId: string): boolean {
    return this.db.prepare(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM guild_boards WHERE guild_id <> ?) OR
      EXISTS (SELECT 1 FROM missions WHERE guild_id <> ?) OR
      EXISTS (SELECT 1 FROM preferences WHERE guild_id <> ?) OR
      EXISTS (SELECT 1 FROM player_profiles WHERE guild_id <> ?)`)
      .get(guildId, guildId, guildId, guildId) !== undefined;
  }

  board(guildId: string): Board | null {
    const row = this.db.prepare(`SELECT guild_id AS "guildId", forum_id AS "forumId",
      control_thread_id AS "controlThreadId", control_message_id AS "controlMessageId"
      FROM guild_boards WHERE guild_id = ?`).get(guildId) as unknown as Board | undefined;
    return row ? { ...row } : null;
  }

  saveBoard(board: Board): void {
    this.db.prepare(`INSERT INTO guild_boards (guild_id, forum_id, control_thread_id, control_message_id) VALUES (?, ?, ?, ?)
      ON CONFLICT (guild_id) DO UPDATE SET forum_id = excluded.forum_id, control_thread_id = excluded.control_thread_id,
      control_message_id = excluded.control_message_id`)
      .run(board.guildId, board.forumId, board.controlThreadId, board.controlMessageId);
  }

  getMission(guildId: string, id: string): Mission | null {
    return this.transaction(() => this.readMission(guildId, id), false);
  }

  listMissions(guildId: string, query: MemberMissionQuery): Mission[] {
    const where = ['guild_id = ?'];
    const args: (string | number)[] = [guildId];
    if (query.view === 'active') where.push("status IN ('open', 'in_progress') AND thread_id IS NOT NULL");
    if (query.view === 'history') where.push("status IN ('completed', 'cancelled')");
    if (query.view === 'mine') {
      where.push(`(owner_id = ? OR EXISTS (SELECT 1 FROM mission_events e
        WHERE e.guild_id = missions.guild_id AND e.mission_id = missions.id AND e.user_id = ? AND e.kind = 'joined'))`);
      args.push(query.userId, query.userId);
    }
    if (query.category) {
      where.push('category = ?');
      args.push(query.category);
    }
    if (query.forumId !== undefined) {
      where.push('forum_id = ?');
      args.push(query.forumId);
    }
    if (query.status !== undefined) {
      where.push('status = ?');
      args.push(query.status);
    }
    if (query.hasSpace) {
      where.push(`status = 'open' AND (SELECT COUNT(*) FROM mission_roster r
        WHERE r.guild_id = missions.guild_id AND r.mission_id = missions.id) < capacity`);
    }
    const order = query.view === 'active' ? 'created_at' : 'updated_at';
    args.push(pageLimit(query.limit), pageOffset(query.offset));
    return this.transaction(() => this.missions(`SELECT ${missionColumns} FROM missions WHERE ${where.join(' AND ')}
      ORDER BY ${order} DESC, id DESC LIMIT ? OFFSET ?`, args), false);
  }

  createMission(actor: Actor, forumId: string, input: MissionInput, id: string): Mission {
    return this.transaction(() => {
      const existing = this.readMission(actor.guildId, id);
      if (existing) {
        if (existing.ownerId !== actor.userId || existing.forumId !== forumId) {
          throw new DomainError('This mission submission belongs to another member or forum.');
        }
        return existing;
      }

      const validated = missionInput(input);
      const { guildId, userId } = actor;
      const at = now();
      this.db.prepare(`INSERT INTO missions (guild_id, id, owner_id, category, title, description, starts_at,
        rally, capacity, status, thread_id, forum_id, created_at, updated_at, revision, synced_revision, assistance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?, 1, 0, NULL)`)
        .run(guildId, id, userId, validated.category, validated.title, validated.description,
          validated.startsAt, validated.rally, validated.capacity, forumId, at, at);
      const addRole = this.db.prepare(`INSERT INTO mission_slots (guild_id, mission_id, name, seats, position)
        VALUES (?, ?, ?, ?, ?)`);
      for (const [position, slot] of validated.slots.entries()) {
        addRole.run(guildId, id, slot.name, slot.count, position);
      }
      const mission = this.requireMission(guildId, id);
      this.addEvent(mission, userId, 'created', mission.title);
      this.enqueue(mission, userId, 'newMissions', mission.title);
      return mission;
    });
  }

  join(actor: Actor, id: string, role: string | null): Mission {
    return this.transaction(() => {
      const mission = this.requireMission(actor.guildId, id);
      if (mission.status !== 'open') throw new DomainError('This mission is no longer recruiting.');
      if (mission.ownerId === actor.userId) throw new DomainError('You are already the mission lead.');

      const slot = role === null ? undefined : mission.slots.find((entry) => normalizedRole(entry.name) === normalizedRole(role));
      if (role !== null && !slot) throw new DomainError('This crew role is unavailable.');
      const seat = slot?.name ?? null;
      const member = mission.roster.find((entry) => entry.userId === actor.userId);
      if (member && member.role === seat) return mission;
      const seatLimit = slot?.count ?? mission.capacity - mission.slots.reduce((sum, entry) => sum + entry.count, 0);
      const taken = mission.roster.filter((entry) => entry.role === seat).length;
      if (taken >= seatLimit) throw new DomainError(seat ? `All ${seat} seats are filled.` : 'All general seats are filled.');

      const at = now();
      this.db.prepare(`INSERT INTO mission_roster (guild_id, mission_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, mission_id, user_id) DO UPDATE SET role = excluded.role`)
        .run(actor.guildId, id, actor.userId, seat, at);
      return this.change(mission, actor, member ? 'role_changed' : 'joined', seat ?? 'General seat', at);
    });
  }

  leave(actor: Actor, id: string): Mission {
    return this.transaction(() => {
      const mission = this.requireMission(actor.guildId, id);
      if (!isActive(mission.status)) throw new DomainError('The crew roster is closed.');
      if (mission.ownerId === actor.userId) throw new DomainError('The mission lead can use the mission controls to cancel it.');
      const member = mission.roster.find((entry) => entry.userId === actor.userId);
      if (!member) return mission;
      this.db.prepare('DELETE FROM mission_roster WHERE guild_id = ? AND mission_id = ? AND user_id = ?')
        .run(actor.guildId, id, actor.userId);
      return this.change(mission, actor, 'left', member.role ?? 'General seat', now());
    });
  }

  setStatus(actor: Actor, id: string, status: Status): Mission {
    return this.transaction(() => {
      const mission = this.requireMission(actor.guildId, id);
      if (mission.ownerId !== actor.userId && !actor.manage) {
        throw new DomainError('Only the mission lead or a moderator can update its status.');
      }
      if (mission.status === status) return mission;
      if (!canTransition(mission.status, status)) throw new DomainError('That status change is unavailable.');

      this.db.prepare('UPDATE missions SET status = ? WHERE guild_id = ? AND id = ?').run(status, actor.guildId, id);
      const updated = this.change(mission, actor, 'status', status, now());
      this.enqueue(updated, actor.userId, 'missionUpdates', status);
      return updated;
    });
  }

  requestAssistance(actor: Actor, id: string, note: string): Mission {
    return this.transaction(() => {
      const mission = this.requireMission(actor.guildId, id);
      if (!isActive(mission.status)) throw new DomainError('Assistance requests are limited to active missions.');
      if (mission.ownerId !== actor.userId && !mission.roster.some((member) => member.userId === actor.userId)) {
        throw new DomainError('Only the mission lead or a crew member can request assistance.');
      }
      const detail = boundedText(note, 'Assistance request', 1, 500);
      if (mission.assistance === detail) return mission;

      this.db.prepare('UPDATE missions SET assistance = ? WHERE guild_id = ? AND id = ?').run(detail, actor.guildId, id);
      const updated = this.change(mission, actor, 'assistance', detail, now());
      this.enqueue(updated, actor.userId, 'assistance', detail);
      return updated;
    });
  }

  history(guildId: string, id: string, limit = 20, offset = 0): MissionEvent[] {
    return this.db.prepare(`SELECT kind, user_id AS "userId", detail, at FROM mission_events
      WHERE guild_id = ? AND mission_id = ? ORDER BY revision DESC LIMIT ? OFFSET ?`)
      .all(guildId, id, pageLimit(limit), pageOffset(offset)).map((row) => ({ ...row }) as unknown as MissionEvent);
  }

  getPreferences(guildId: string, userId: string): Preferences {
    const row = this.db.prepare('SELECT * FROM preferences WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
    return { newMissions: row?.new_missions === 1, missionUpdates: row?.mission_updates === 1, assistance: row?.assistance === 1 };
  }

  setPreferences(guildId: string, userId: string, value: Preferences): void {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO preferences (guild_id, user_id, new_missions, mission_updates, assistance) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (guild_id, user_id) DO UPDATE SET new_missions = excluded.new_missions,
        mission_updates = excluded.mission_updates, assistance = excluded.assistance`)
        .run(guildId, userId, Number(value.newMissions), Number(value.missionUpdates), Number(value.assistance));
      const disable = this.db.prepare('DELETE FROM notification_outbox WHERE guild_id = ? AND user_id = ? AND kind = ?');
      for (const kind of Object.keys(preferenceColumns) as NotificationKind[]) {
        if (!value[kind]) disable.run(guildId, userId, kind);
      }
    });
  }

  getProfile(guildId: string, userId: string): Profile | null {
    const profile = this.db.prepare('SELECT handle, ships, roles FROM player_profiles WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId) as unknown as Profile | undefined;
    return profile ? { ...profile } : null;
  }

  setProfile(guildId: string, userId: string, value: Profile): void {
    this.db.prepare(`INSERT INTO player_profiles (guild_id, user_id, handle, ships, roles) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (guild_id, user_id) DO UPDATE SET handle = excluded.handle, ships = excluded.ships, roles = excluded.roles`)
      .run(guildId, userId, boundedText(value.handle, 'Player handle', 1, 50),
        boundedText(value.ships, 'Equipment', 0, 250), boundedText(value.roles, 'Roles', 0, 250));
  }

  pendingMissions(limit = 25, guildId?: string, excludedIds: readonly string[] = [], forumId?: string): Mission[] {
    const where = ['(thread_id IS NULL OR synced_revision < revision)'];
    const args: (string | number)[] = [];
    if (guildId !== undefined) {
      where.push('guild_id = ?');
      args.push(guildId);
    }
    if (forumId !== undefined) {
      where.push('forum_id = ?');
      args.push(forumId);
    }
    if (excludedIds.length) {
      where.push('id NOT IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify(excludedIds));
    }
    args.push(pageLimit(limit));
    return this.transaction(() => this.missions(`SELECT ${missionColumns} FROM missions WHERE ${where.join(' AND ')}
      ORDER BY updated_at, id LIMIT ?`, args), false);
  }

  recordThread(guildId: string, id: string, threadId: string): void {
    this.db.prepare('UPDATE missions SET thread_id = ? WHERE guild_id = ? AND id = ? AND thread_id IS NULL')
      .run(threadId, guildId, id);
  }

  clearThread(guildId: string, id: string, threadId: string): void {
    this.db.prepare('UPDATE missions SET thread_id = NULL, synced_revision = 0 WHERE guild_id = ? AND id = ? AND thread_id = ?')
      .run(guildId, id, threadId);
  }

  markSynced(guildId: string, id: string, revision: number): void {
    this.db.prepare(`UPDATE missions SET synced_revision = ? WHERE guild_id = ? AND id = ? AND thread_id IS NOT NULL
      AND synced_revision < ? AND revision >= ?`).run(revision, guildId, id, revision, revision);
  }

  // One worker delivers this at least once. Send and acknowledgement span two systems.
  pendingNotifications(limit = 25, guildId?: string): PendingNotification[] {
    const scope = guildId === undefined ? '' : 'AND n.guild_id = ?';
    const args = guildId === undefined ? [now(), pageLimit(limit)] : [now(), guildId, pageLimit(limit)];
    return this.db.prepare(`SELECT n.id, n.guild_id AS "guildId", n.mission_id AS "missionId", n.user_id AS "userId",
      n.kind, n.detail, n.attempts FROM notification_outbox n
      JOIN missions m ON m.guild_id = n.guild_id AND m.id = n.mission_id
      WHERE m.thread_id IS NOT NULL AND n.available_at <= ? ${scope} ORDER BY n.available_at, n.id LIMIT ?`)
      .all(...args).map((row) => ({ ...row }) as unknown as PendingNotification);
  }

  markNotificationSent(id: string): void {
    this.dropNotification(id);
  }

  retryNotification(id: string, delayMs: number): void {
    const delay = Math.max(0, Math.min(86_400_000, Math.trunc(delayMs) || 0));
    this.db.prepare('UPDATE notification_outbox SET attempts = attempts + 1, available_at = ? WHERE id = ?')
      .run(new Date(Date.now() + delay).toISOString(), id);
  }

  dropNotification(id: string): void {
    this.db.prepare('DELETE FROM notification_outbox WHERE id = ?').run(id);
  }

  /** Mission totals for the staff console. `since` bounds the recently closed count. */
  missionCounts(guildId: string, since: string, forumId?: string): MissionCounts {
    const scope = forumId === undefined ? '' : 'AND forum_id = ?';
    const args = forumId === undefined ? [since, guildId] : [since, guildId, forumId];
    const row = this.db.prepare(`SELECT
        SUM(status = 'open') AS open,
        SUM(status = 'in_progress') AS "inProgress",
        SUM(status IN ('open', 'in_progress') AND assistance IS NOT NULL) AS assistance,
        SUM(thread_id IS NULL OR synced_revision < revision) AS unsynced,
        SUM(status IN ('completed', 'cancelled') AND updated_at >= ?) AS "closedRecently"
      FROM missions WHERE guild_id = ? ${scope}`).get(...args) ?? {};
    const count = (key: string) => Number(row[key] ?? 0);
    return {
      open: count('open'),
      inProgress: count('inProgress'),
      assistance: count('assistance'),
      unsynced: count('unsynced'),
      closedRecently: count('closedRecently'),
    };
  }

  /** Staff mission list. Unlike member lists, it includes active missions that are not yet published. */
  consoleMissions(guildId: string, query: ConsoleQuery): Mission[] {
    const where = ['guild_id = ?'];
    const args: (string | number)[] = [guildId];
    if (query.view === 'active') where.push("status IN ('open', 'in_progress')");
    if (query.view === 'history') where.push("status IN ('completed', 'cancelled')");
    if (query.view === 'attention') {
      where.push(`status IN ('open', 'in_progress')
        AND (assistance IS NOT NULL OR thread_id IS NULL OR synced_revision < revision)`);
    }
    if (query.category) {
      where.push('category = ?');
      args.push(query.category);
    }
    if (query.forumId !== undefined) {
      where.push('forum_id = ?');
      args.push(query.forumId);
    }
    const search = query.search?.trim();
    if (search) {
      where.push("(title LIKE ? ESCAPE '\\' OR id = ?)");
      args.push(`%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`, search);
    }
    const order = query.view === 'history' ? 'updated_at DESC' : 'created_at DESC';
    args.push(pageLimit(query.limit), pageOffset(query.offset));
    return this.transaction(() => this.missions(`SELECT ${missionColumns} FROM missions WHERE ${where.join(' AND ')}
      ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`, args), false);
  }

  /** Published active missions with an assistance request, newest first. */
  assistanceRequests(guildId: string, limit: number, forumId?: string): Mission[] {
    const scope = forumId === undefined ? '' : 'AND forum_id = ?';
    const args = forumId === undefined ? [guildId, pageLimit(limit)] : [guildId, forumId, pageLimit(limit)];
    return this.transaction(() => this.missions(`SELECT ${missionColumns} FROM missions
      WHERE guild_id = ? AND status IN ('open', 'in_progress') AND assistance IS NOT NULL AND thread_id IS NOT NULL ${scope}
      ORDER BY (SELECT e.at FROM mission_events e WHERE e.guild_id = missions.guild_id AND e.mission_id = missions.id
        AND e.kind = 'assistance' ORDER BY e.revision DESC LIMIT 1) DESC, id DESC LIMIT ?`, args), false);
  }

  /** The latest assistance event for a mission, if any. */
  latestAssistance(guildId: string, id: string): MissionEvent | null {
    const row = this.db.prepare(`SELECT kind, user_id AS "userId", detail, at FROM mission_events
      WHERE guild_id = ? AND mission_id = ? AND kind = 'assistance' ORDER BY revision DESC LIMIT 1`).get(guildId, id);
    return row ? { ...row } as unknown as MissionEvent : null;
  }

  /** Activity across all missions in a guild, newest first. */
  recentEvents(guildId: string, limit: number, forumId?: string): RecentEvent[] {
    const scope = forumId === undefined ? '' : 'AND m.forum_id = ?';
    const args = forumId === undefined ? [guildId, pageLimit(limit)] : [guildId, forumId, pageLimit(limit)];
    return this.db.prepare(`SELECT e.mission_id AS "missionId", m.title, e.kind, e.user_id AS "userId", e.detail, e.at
      FROM mission_events e JOIN missions m ON m.guild_id = e.guild_id AND m.id = e.mission_id
      WHERE e.guild_id = ? ${scope} ORDER BY e.at DESC, e.mission_id DESC, e.revision DESC LIMIT ?`)
      .all(...args).map((row) => ({ ...row }) as unknown as RecentEvent);
  }

  outboxSummary(guildId: string, forumId?: string): OutboxSummary {
    const scope = forumId === undefined ? '' : `AND EXISTS (SELECT 1 FROM missions m
      WHERE m.guild_id = n.guild_id AND m.id = n.mission_id AND m.forum_id = ?)`;
    const args = forumId === undefined ? [guildId] : [guildId, forumId];
    const row = this.db.prepare(`SELECT COUNT(*) AS total,
        SUM(kind = 'newMissions') AS "newMissions",
        SUM(kind = 'missionUpdates') AS "missionUpdates",
        SUM(kind = 'assistance') AS assistance,
        SUM(attempts > 0) AS retrying,
        MIN(available_at) AS "oldestDue"
      FROM notification_outbox n WHERE guild_id = ? ${scope}`).get(...args) ?? {};
    const count = (key: string) => Number(row[key] ?? 0);
    return {
      total: count('total'),
      newMissions: count('newMissions'),
      missionUpdates: count('missionUpdates'),
      assistance: count('assistance'),
      retrying: count('retrying'),
      oldestDue: typeof row.oldestDue === 'string' ? row.oldestDue : null,
    };
  }

  /** How many members opted in to each kind of direct message. */
  preferenceCounts(guildId: string): Record<NotificationKind, number> {
    const row = this.db.prepare(`SELECT SUM(new_missions) AS "newMissions", SUM(mission_updates) AS "missionUpdates",
      SUM(assistance) AS assistance FROM preferences WHERE guild_id = ?`).get(guildId) ?? {};
    return {
      newMissions: Number(row.newMissions ?? 0),
      missionUpdates: Number(row.missionUpdates ?? 0),
      assistance: Number(row.assistance ?? 0),
    };
  }

  async backup(path: string): Promise<void> {
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true });
    const stagingDirectory = mkdtempSync(join(directory, '.gmc-backup-'));
    const stagingPath = join(stagingDirectory, 'data.sqlite');
    try {
      await backup(this.db, stagingPath);
      chmodSync(stagingPath, 0o600);
      // Publish the completed backup without replacing a file at the same path.
      try {
        await link(stagingPath, path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(code)) throw error;
        await copyFile(stagingPath, path, constants.COPYFILE_EXCL);
      }
    } finally {
      rmSync(stagingPath, { force: true });
      rmdirSync(stagingDirectory);
    }
  }

  exportPostgres(): string {
    return this.transaction(() => {
      const lines = ['BEGIN;', 'SET LOCAL standard_conforming_strings = on;', schema.trim()];
      for (const table of exportTables) {
        for (const row of this.db.prepare(`SELECT * FROM ${table}`).iterate()) {
          const columns = Object.keys(row).map((column) => `"${column}"`).join(', ');
          const values = Object.values(row).map(sqlLiteral).join(', ');
          lines.push(`INSERT INTO ${table} (${columns}) VALUES (${values});`);
        }
      }
      lines.push('COMMIT;', '');
      return lines.join('\n');
    }, false);
  }

  private transaction<T>(operation: () => T, write = true): T {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private readMission(guildId: string, id: string): Mission | null {
    const row = this.db.prepare(`SELECT ${missionColumns} FROM missions WHERE guild_id = ? AND id = ?`)
      .get(guildId, id) as unknown as MissionRow | undefined;
    return row ? this.withCrew(row) : null;
  }

  private requireMission(guildId: string, id: string): Mission {
    const mission = this.readMission(guildId, id);
    if (!mission) throw new DomainError('This mission is unavailable.');
    return mission;
  }

  private missions(sql: string, args: (string | number)[]): Mission[] {
    return this.db.prepare(sql).all(...args).map((row) => this.withCrew(row as unknown as MissionRow));
  }

  private withCrew(row: MissionRow): Mission {
    const slots = this.db.prepare(`SELECT name, seats AS count FROM mission_slots
      WHERE guild_id = ? AND mission_id = ? ORDER BY position`).all(row.guildId, row.id)
      .map((slot) => ({ ...slot }) as unknown as Mission['slots'][number]);
    const roster = this.db.prepare(`SELECT user_id AS "userId", role FROM mission_roster
      WHERE guild_id = ? AND mission_id = ? ORDER BY joined_at, user_id`).all(row.guildId, row.id)
      .map((member) => ({ ...member }) as unknown as Mission['roster'][number]);
    return { ...row, slots, roster };
  }

  private change(mission: Mission, actor: Actor, kind: string, detail: string, at: string): Mission {
    this.db.prepare('UPDATE missions SET revision = revision + 1, updated_at = ? WHERE guild_id = ? AND id = ?')
      .run(at, actor.guildId, mission.id);
    const updated = this.requireMission(actor.guildId, mission.id);
    this.addEvent(updated, actor.userId, kind, detail);
    return updated;
  }

  private addEvent(mission: Mission, userId: string, kind: string, detail: string): void {
    this.db.prepare(`INSERT INTO mission_events (guild_id, mission_id, revision, kind, user_id, detail, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(mission.guildId, mission.id, mission.revision, kind, userId, detail, mission.updatedAt);
  }

  private enqueue(mission: Mission, actorId: string, kind: NotificationKind, detail: string): void {
    const column = preferenceColumns[kind];
    const where = ['guild_id = ?', 'user_id <> ?', `${column} = 1`];
    const args = [mission.guildId, actorId];
    if (kind === 'missionUpdates') {
      where.push(`(user_id = ? OR EXISTS (SELECT 1 FROM mission_roster r
        WHERE r.guild_id = preferences.guild_id AND r.mission_id = ? AND r.user_id = preferences.user_id))`);
      args.push(mission.ownerId, mission.id);
    }
    const recipients = this.db.prepare(`SELECT user_id FROM preferences WHERE ${where.join(' AND ')}`).all(...args);
    const insert = this.db.prepare(`INSERT INTO notification_outbox
      (id, guild_id, mission_id, user_id, kind, detail, available_at, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`);
    for (const recipient of recipients) {
      insert.run(randomUUID(), mission.guildId, mission.id, String(recipient.user_id), kind, detail, mission.updatedAt);
    }
  }
}

function now(): string {
  return new Date().toISOString();
}

function pageLimit(limit: number): number {
  return Math.max(1, Math.min(100, Math.trunc(limit) || 1));
}

function pageOffset(offset: number): number {
  return Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
}

function sqlLiteral(value: SQLOutputValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  throw new Error('Unexpected binary field in PostgreSQL export.');
}
