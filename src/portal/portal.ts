import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SnowflakeUtil } from 'discord.js';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebConfig } from '../config.js';
import { CATEGORIES, DomainError, isActive, type Actor, type Board, type Category, type Mission, type Preferences, type Status } from '../domain.js';
import { safeError } from '../discord/errors.js';
import type { SyncFailure } from '../discord/sync.js';
import type { Store } from '../store.js';
import { UnavailableError, type Directory, type Viewer } from './directory.js';
import { detail, eventView, summary, type MissionSummary } from './dto.js';
import type { OAuth } from './oauth.js';
import { parseCookies, serializeCookie, sign, verify } from './session.js';

export interface PortalHealth {
  discord: boolean;
  command: boolean;
  database: boolean;
}

export interface PortalSync {
  syncMission(guildId: string, id: string): Promise<Mission>;
  retryNow(guildId: string, id: string): Promise<Mission>;
  failures(): Map<string, SyncFailure>;
}

export interface PortalOptions {
  config: WebConfig;
  guildId: string;
  store: Store;
  directory: Directory;
  oauth: OAuth;
  sync: PortalSync;
  health(): PortalHealth;
  /** Directory holding the SQLite database; backups are written to its backups/ folder. */
  dataDirectory: string;
  /** Project root holding web/public and dist/public. */
  rootDirectory: string;
  logger: Pick<FastifyBaseLogger, 'warn' | 'error'>;
  /** How long a request waits for the forum post before answering that the update is queued. */
  syncWaitMs?: number;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

type Level = 'member' | 'moderator' | 'operator';
type Json = Record<string, unknown>;

const sessionDays = 7;
const missionPage = 12;
const consolePage = 25;
const activityPage = 20;
const idPattern = /^\d{15,22}$/;
const filePattern = /^gmc-(?:backup-\d{8}-\d{6}-[a-f0-9]{8}\.sqlite|postgres-\d{8}-\d{6}-[a-f0-9]{8}\.sql)$/;

const htmlPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' https://cdn.discordapp.com data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const staticFiles: Record<string, { path: string[]; type: string }> = {
  '/': { path: ['web', 'public', 'index.html'], type: 'text/html; charset=utf-8' },
  '/app.css': { path: ['web', 'public', 'app.css'], type: 'text/css; charset=utf-8' },
  '/favicon.svg': { path: ['web', 'public', 'favicon.svg'], type: 'image/svg+xml' },
};

function stamp(date: Date): string {
  const time = date.toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  return `${time}-${randomBytes(4).toString('hex')}`;
}

function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'The request body must be a JSON object.');
  return value as Json;
}

function text(body: Json, key: string, max: number, required = false): string {
  const value = body[key] ?? '';
  if (typeof value !== 'string' || value.length > max * 4) throw new HttpError(400, `The ${key} field is invalid.`);
  if (required && !value.trim()) throw new HttpError(400, `The ${key} field is required.`);
  return value;
}

function categoryFrom(value: unknown): Category {
  const category = CATEGORIES.find((item) => item === value);
  if (!category) throw new HttpError(400, 'Choose a mission category.');
  return category;
}

function statusFrom(value: unknown): Status {
  if (value === 'in_progress' || value === 'completed' || value === 'cancelled') return value;
  throw new HttpError(400, 'Choose a mission status.');
}

function offsetFrom(value: unknown): number {
  if (value === undefined) return 0;
  const offset = Number(value);
  if (typeof value !== 'string' || !/^\d{1,6}$/.test(value) || !Number.isSafeInteger(offset)) throw new HttpError(400, 'The page is invalid.');
  return offset;
}

export function registerPortal(app: FastifyInstance, options: PortalOptions): void {
  const { config, guildId, store, directory, oauth, sync, logger } = options;
  const secure = config.origin.startsWith('https:');
  const sessionCookie = secure ? '__Host-gmc_session' : 'gmc_session';
  const stateCookie = secure ? '__Host-gmc_oauth' : 'gmc_oauth';
  const sessionPurpose = `gmc-session:${guildId}`;
  const oauthPurpose = `gmc-oauth:${guildId}`;
  const redirectUri = `${config.origin}/auth/callback`;
  const backups = join(options.dataDirectory, 'backups', guildId);
  const syncWaitMs = options.syncWaitMs ?? 8_000;
  let maintenanceBusy = false;

  function sessionUser(request: FastifyRequest): string | null {
    const session = verify<{ exp: number; u: string }>(config.sessionSecret, sessionPurpose, parseCookies(request.headers.cookie)[sessionCookie]);
    return typeof session?.u === 'string' && idPattern.test(session.u) ? session.u : null;
  }

  async function viewerFor(request: FastifyRequest, level: Level = 'member'): Promise<Viewer> {
    const userId = sessionUser(request);
    if (!userId) throw new HttpError(401, 'Sign in with Discord to continue.');
    const fresh = level !== 'member' || (request.method !== 'GET' && request.method !== 'HEAD');
    const viewer = await directory.viewer(userId, fresh);
    if (!viewer?.access.member) throw new HttpError(403, 'Your Discord account cannot view the mission board.');
    if (level !== 'member' && !viewer.access.moderator) throw new HttpError(403, 'Manage Threads in the mission forum is required.');
    if (level === 'operator' && !viewer.access.operator) throw new HttpError(403, 'Manage Server permission is required.');
    return viewer;
  }

  async function requireMaintenance(request: FastifyRequest): Promise<void> {
    await viewerFor(request, 'operator');
    requireBoard();
    if (store.hasOtherGuildData(guildId)) {
      throw new HttpError(409, 'Web maintenance requires a database dedicated to this Discord server. Use the host backup or export command for a shared database.');
    }
  }

  function actor(viewer: Viewer): Actor {
    return { guildId, userId: viewer.id, manage: viewer.access.moderator };
  }

  function requireBoard(): Board {
    const board = store.board(guildId);
    if (!board) throw new HttpError(409, 'The mission board is not set up yet. Ask a moderator to run /gmc-setup in Discord.');
    return board;
  }

  function memberMission(viewer: Viewer, id: string): Mission {
    if (!idPattern.test(id)) throw new HttpError(404, 'This mission is unavailable.');
    const board = requireBoard();
    const mission = store.getMission(guildId, id);
    if (!mission || mission.forumId !== board.forumId) throw new HttpError(404, 'This mission is unavailable.');
    const onCrew = mission.ownerId === viewer.id || mission.roster.some((member) => member.userId === viewer.id);
    if (isActive(mission.status) && !mission.threadId && !onCrew && !viewer.access.moderator) {
      throw new HttpError(404, 'This mission is still being published.');
    }
    return mission;
  }

  function peopleIds(missions: Mission[], full: boolean): string[] {
    return missions.flatMap((mission) => full ? [mission.ownerId, ...mission.roster.map((member) => member.userId)] : [mission.ownerId]);
  }

  async function publish(mission: Mission): Promise<{ mission: Mission; queued: boolean }> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), syncWaitMs); });
    try {
      const result = await Promise.race([sync.syncMission(guildId, mission.id), timeout]);
      if (result === 'timeout') return { mission: store.getMission(guildId, mission.id) ?? mission, queued: true };
      return { mission: result, queued: false };
    } catch (error) {
      logger.warn({ guildId, missionId: mission.id, error: safeError(error) }, 'Saved mission pending Discord synchronization');
      return { mission: store.getMission(guildId, mission.id) ?? mission, queued: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function saved(viewer: Viewer, mission: Mission, message: string) {
    const result = await publish(mission);
    const people = await directory.people(peopleIds([result.mission], true)).catch(() => new Map());
    return {
      mission: detail(result.mission, people, viewer.id, viewer.access),
      notice: result.queued ? `${message} The forum update will retry automatically.` : message,
    };
  }

  function syncInfo(mission: Mission, failures: Map<string, SyncFailure>) {
    const pending = !mission.threadId || mission.syncedRevision < mission.revision;
    // A failure only matters while the mission still has unpublished changes.
    const failure = pending ? failures.get(mission.id) : undefined;
    return {
      revision: mission.revision,
      syncedRevision: mission.syncedRevision,
      hasThread: Boolean(mission.threadId),
      pending,
      attempts: failure?.attempts ?? 0,
      retryAt: failure && failure.at > Date.now() ? new Date(failure.at).toISOString() : null,
      error: failure?.error ?? null,
    };
  }

  async function sendStatic(reply: FastifyReply, path: string[], type: string) {
    try {
      const body = await readFile(join(options.rootDirectory, ...path));
      reply.header('content-type', type).header('cache-control', 'no-cache');
      if (type.startsWith('text/html')) reply.header('content-security-policy', htmlPolicy);
      return reply.send(body);
    } catch {
      return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
    }
  }

  async function backupFiles() {
    let names: string[] = [];
    try {
      names = (await readdir(backups, { withFileTypes: true }))
        .filter((file) => file.isFile() && filePattern.test(file.name))
        .map((file) => file.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const files = await Promise.all(names.map(async (name) => {
      const info = await lstat(join(backups, name));
      return { name, kind: name.startsWith('gmc-backup-') ? 'SQLite backup' : 'PostgreSQL export', size: info.size, createdAt: info.mtime.toISOString() };
    }));
    return files.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function maintenance<T>(task: () => Promise<T>): Promise<T> {
    if (maintenanceBusy) throw new HttpError(409, 'Another backup or export is running. Try again when it finishes.');
    maintenanceBusy = true;
    try {
      await mkdir(backups, { recursive: true, mode: 0o700 });
      return await task();
    } finally {
      maintenanceBusy = false;
    }
  }

  app.register(async (scope) => {
    scope.addHook('onSend', async (request, reply, payload) => {
      reply.header('x-content-type-options', 'nosniff');
      reply.header('referrer-policy', 'no-referrer');
      reply.header('x-frame-options', 'DENY');
      if (request.url.startsWith('/api/') || request.url.startsWith('/auth/')) reply.header('cache-control', 'no-store');
      return payload;
    });

    scope.addHook('onRequest', async (request) => {
      if (request.method === 'GET' || request.method === 'HEAD') return;
      const origin = request.headers.origin;
      const referer = request.headers.referer;
      const sameOrigin = origin ? origin === config.origin : typeof referer === 'string' && referer.startsWith(`${config.origin}/`);
      if (!sameOrigin || request.headers['x-gmc-request'] !== '1') {
        throw new HttpError(403, 'This request must come from the Guild Mission Control site.');
      }
    });

    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof HttpError) return reply.code(error.status).send({ error: error.message });
      if (error instanceof DomainError) return reply.code(400).send({ error: error.message });
      if (error instanceof UnavailableError) return reply.code(503).send({ error: error.message });
      const status = (error as { statusCode?: unknown }).statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        return reply.code(status).send({ error: 'The request was not valid.' });
      }
      logger.error({ error: safeError(error), method: request.method, url: request.routeOptions.url }, 'Portal request failed');
      return reply.code(500).send({ error: 'Guild Mission Control could not complete that request.' });
    });

    scope.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found.' });
      return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
    });

    // Static site
    for (const [route, file] of Object.entries(staticFiles)) {
      scope.get(route, (_request, reply) => sendStatic(reply, file.path, file.type));
    }
    scope.get<{ Params: { file: string } }>('/assets/:file', (request, reply) => {
      const { file } = request.params;
      if (!/^[a-z0-9-]+\.js$/.test(file)) return reply.code(404).send('Not found');
      return sendStatic(reply, ['dist', 'public', 'assets', file], 'text/javascript; charset=utf-8');
    });

    // Discord sign-in
    scope.get('/auth/login', async (_request, reply) => {
      const clientId = config.clientId ?? directory.applicationId();
      if (!clientId) return reply.redirect('/#/signin?error=offline');
      const state = randomBytes(18).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      reply.header('set-cookie', serializeCookie(stateCookie, sign(config.sessionSecret, oauthPurpose, { s: state, v: verifier, exp: Date.now() + 600_000 }), {
        maxAgeSeconds: 600, secure,
      }));
      return reply.redirect(oauth.authorizeUrl({ clientId, redirectUri, state, challenge }));
    });

    scope.get<{ Querystring: { code?: string; state?: string; error?: string; iss?: string } }>('/auth/callback', async (request, reply) => {
      const clearState = serializeCookie(stateCookie, '', { maxAgeSeconds: 0, secure });
      const finish = (location: string, cookies: string[] = []) => reply.header('set-cookie', [clearState, ...cookies]).redirect(location);
      const expected = verify<{ exp: number; s: string; v: string }>(config.sessionSecret, oauthPurpose, parseCookies(request.headers.cookie)[stateCookie]);
      const { code, state, error, iss } = request.query;
      if (!expected || typeof state !== 'string' || expected.s !== state
        || typeof expected.v !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(expected.v)
        || (iss !== undefined && iss !== 'https://discord.com')) {
        return finish('/#/signin?error=state');
      }
      if (error) return finish('/#/signin?error=denied');
      if (typeof code !== 'string' || !code || code.length > 200) return finish('/#/signin?error=state');
      const clientId = config.clientId ?? directory.applicationId();
      if (!clientId) return finish('/#/signin?error=offline');
      let userId: string;
      try {
        userId = await oauth.identify({ clientId, clientSecret: config.clientSecret, redirectUri, code, verifier: expected.v });
      } catch (failure) {
        logger.warn({ error: safeError(failure) }, 'Discord sign-in failed');
        return finish('/#/signin?error=discord');
      }
      let viewer: Viewer | null;
      try {
        viewer = await directory.viewer(userId, true);
      } catch (failure) {
        logger.warn({ error: safeError(failure) }, 'Discord member lookup failed during sign-in');
        return finish('/#/signin?error=offline');
      }
      if (!viewer) return finish('/#/signin?error=member');
      if (!viewer.access.member) return finish('/#/signin?error=access');
      const token = sign(config.sessionSecret, sessionPurpose, { u: userId, exp: Date.now() + sessionDays * 86_400_000 });
      return finish('/', [serializeCookie(sessionCookie, token, { maxAgeSeconds: sessionDays * 86_400, secure })]);
    });

    scope.post('/auth/logout', async (_request, reply) => {
      reply.header('set-cookie', serializeCookie(sessionCookie, '', { maxAgeSeconds: 0, secure }));
      return reply.code(204).send();
    });

    // Member API
    scope.get('/api/session', async (request) => {
      const userId = sessionUser(request);
      if (!userId) return { signedIn: false };
      const viewer = await directory.viewer(userId);
      if (!viewer?.access.member) return { signedIn: true, access: false };
      const board = store.board(guildId);
      return {
        signedIn: true,
        access: true,
        viewer: { id: viewer.id, name: viewer.name, avatarUrl: viewer.avatarUrl, ...viewer.access },
        board: { configured: Boolean(board), forumUrl: board ? `https://discord.com/channels/${guildId}/${board.forumId}` : null },
        categories: CATEGORIES,
      };
    });

    scope.get<{ Querystring: { view?: string; category?: string; offset?: string; status?: string; hasSpace?: string } }>('/api/missions', async (request) => {
      const viewer = await viewerFor(request);
      const view = request.query.view ?? 'active';
      if (view !== 'active' && view !== 'mine' && view !== 'history') throw new HttpError(400, 'Choose a mission list.');
      const { status, hasSpace } = request.query;
      if (status !== undefined && (view !== 'active' || (status !== 'open' && status !== 'in_progress'))) {
        throw new HttpError(400, 'Choose Recruiting or In Progress for the active mission list.');
      }
      if (hasSpace !== undefined && (view !== 'active' || hasSpace !== '1')) {
        throw new HttpError(400, 'Open seats is only available for the active mission list.');
      }
      const category = request.query.category ? categoryFrom(request.query.category) : undefined;
      const offset = offsetFrom(request.query.offset);
      const board = store.board(guildId);
      if (!board) return { items: [], hasMore: false, offset, alerts: [] };
      const found = store.listMissions(guildId, {
        view, userId: viewer.id, limit: missionPage + 1, offset, category,
        forumId: board.forumId, status, hasSpace: hasSpace === '1',
      });
      const page = found.slice(0, missionPage);
      const alertMissions = view === 'active' && offset === 0
        ? store.assistanceRequests(guildId, 3, board.forumId)
        : [];
      const alertEvents = alertMissions.map((mission) => store.latestAssistance(guildId, mission.id));
      const people = await directory.people([
        ...peopleIds([...page, ...alertMissions], false),
        ...alertEvents.flatMap((event) => event ? [event.userId] : []),
      ]);
      return {
        items: page.map((mission) => {
          const item: MissionSummary = summary(mission, people, viewer.id);
          if (view === 'mine' && !item.relation) item.relation = 'former';
          return item;
        }),
        hasMore: found.length > missionPage,
        offset,
        alerts: alertMissions.map((mission, index) => {
          const event = alertEvents[index];
          return {
            mission: summary(mission, people, viewer.id),
            note: mission.assistance,
            at: event?.at ?? mission.updatedAt,
            who: event ? people.get(event.userId) ?? null : null,
          };
        }),
      };
    });

    scope.get<{ Params: { id: string } }>('/api/missions/:id', async (request) => {
      const viewer = await viewerFor(request);
      const mission = memberMission(viewer, request.params.id);
      const people = await directory.people(peopleIds([mission], true));
      return { mission: detail(mission, people, viewer.id, viewer.access) };
    });

    scope.get<{ Params: { id: string }; Querystring: { offset?: string } }>('/api/missions/:id/activity', async (request) => {
      const viewer = await viewerFor(request);
      const mission = memberMission(viewer, request.params.id);
      const offset = offsetFrom(request.query.offset);
      const events = store.history(guildId, mission.id, activityPage + 1, offset);
      const page = events.slice(0, activityPage);
      const people = await directory.people(page.map((event) => event.userId));
      return { events: page.map((event) => eventView(event, people)), hasMore: events.length > activityPage, offset };
    });

    scope.post('/api/missions', async (request) => {
      const viewer = await viewerFor(request);
      const board = requireBoard();
      const body = object(request.body);
      const slotsValue = body.slots ?? [];
      if (!Array.isArray(slotsValue) || slotsValue.length > 10) throw new HttpError(400, 'Enter up to 10 named crew roles.');
      const slots = slotsValue.map((slot) => {
        const entry = object(slot);
        if (typeof entry.count !== 'number') throw new HttpError(400, 'Each crew role needs a seat count.');
        return { name: text(entry, 'name', 40, true), count: entry.count };
      });
      const startsAt = body.startsAt === null || body.startsAt === undefined || body.startsAt === '' ? null : text(body, 'startsAt', 40);
      if (typeof body.capacity !== 'number') throw new HttpError(400, 'Enter a crew capacity from 1 to 25.');
      const mission = store.createMission(actor(viewer), board.forumId, {
        category: categoryFrom(body.category),
        title: text(body, 'title', 90),
        description: text(body, 'description', 1000),
        startsAt,
        rally: text(body, 'rally', 150),
        capacity: body.capacity,
        slots,
      }, SnowflakeUtil.generate().toString());
      return saved(viewer, mission, 'Mission posted.');
    });

    scope.post<{ Params: { id: string } }>('/api/missions/:id/join', async (request) => {
      const viewer = await viewerFor(request);
      const mission = memberMission(viewer, request.params.id);
      const body = object(request.body);
      const role = body.role === null || body.role === undefined ? null : text(body, 'role', 40, true);
      if (mission.status !== 'open') throw new HttpError(400, 'Join crew while the mission is recruiting.');
      if (mission.ownerId === viewer.id) throw new HttpError(400, 'As mission lead, you already have a seat.');
      const updated = store.join(actor(viewer), mission.id, role);
      return saved(viewer, updated, 'Crew seat confirmed.');
    });

    scope.post<{ Params: { id: string } }>('/api/missions/:id/leave', async (request) => {
      const viewer = await viewerFor(request);
      const mission = memberMission(viewer, request.params.id);
      if (!mission.roster.some((member) => member.userId === viewer.id)) throw new HttpError(400, 'You have no crew seat to release.');
      return saved(viewer, store.leave(actor(viewer), mission.id), 'Crew seat released.');
    });

    scope.post<{ Params: { id: string } }>('/api/missions/:id/status', async (request) => {
      const viewer = await viewerFor(request);
      const mission = memberMission(viewer, request.params.id);
      const status = statusFrom(object(request.body).status);
      if (mission.ownerId !== viewer.id && !viewer.access.moderator) {
        throw new HttpError(403, 'The mission lead or a moderator can manage this mission.');
      }
      return saved(viewer, store.setStatus(actor(viewer), mission.id, status), 'Mission status saved.');
    });

    scope.post<{ Params: { id: string } }>('/api/missions/:id/assistance', async (request) => {
      const viewer = await viewerFor(request);
      const mission = memberMission(viewer, request.params.id);
      const note = text(object(request.body), 'note', 500, true);
      return saved(viewer, store.requestAssistance(actor(viewer), mission.id, note), 'Assistance request sent.');
    });

    scope.get('/api/me/profile', async (request) => {
      const viewer = await viewerFor(request);
      return { profile: store.getProfile(guildId, viewer.id) };
    });

    scope.put('/api/me/profile', async (request) => {
      const viewer = await viewerFor(request);
      const body = object(request.body);
      store.setProfile(guildId, viewer.id, {
        handle: text(body, 'handle', 50, true),
        ships: text(body, 'ships', 250),
        roles: text(body, 'roles', 250),
      });
      return { profile: store.getProfile(guildId, viewer.id), notice: 'Profile saved.' };
    });

    scope.get('/api/me/preferences', async (request) => {
      const viewer = await viewerFor(request);
      return { preferences: store.getPreferences(guildId, viewer.id) };
    });

    scope.put('/api/me/preferences', async (request) => {
      const viewer = await viewerFor(request);
      const body = object(request.body);
      const preferences = store.getPreferences(guildId, viewer.id);
      const keys = Object.keys(body);
      if (!keys.length) throw new HttpError(400, 'Choose at least one notification setting.');
      for (const key of keys) {
        if (!Object.hasOwn(preferences, key) || typeof body[key] !== 'boolean') {
          throw new HttpError(400, 'Each notification setting must be on or off.');
        }
        preferences[key as keyof Preferences] = body[key];
      }
      store.setPreferences(guildId, viewer.id, preferences);
      return { preferences: store.getPreferences(guildId, viewer.id), notice: 'Notification preferences saved.' };
    });

    // Staff console API
    scope.get('/api/console/overview', async (request) => {
      await viewerFor(request, 'moderator');
      const board = store.board(guildId);
      const forumId = board?.forumId ?? '';
      const failures = sync.failures();
      const pending = store.pendingMissions(10, guildId, [], forumId);
      const recent = store.recentEvents(guildId, 12, forumId);
      const outbox = store.outboxSummary(guildId, forumId);
      const people = await directory.people(recent.map((event) => event.userId));
      return {
        health: { ...options.health(), board: Boolean(board) },
        counts: { ...store.missionCounts(guildId, new Date(Date.now() - 30 * 86_400_000).toISOString(), forumId), queuedMessages: outbox.total },
        sync: pending.map((mission) => ({ id: mission.id, title: mission.title, status: mission.status, ...syncInfo(mission, failures) })),
        outbox,
        optIns: store.preferenceCounts(guildId),
        recent: recent.map((event) => ({ ...eventView(event, people), missionId: event.missionId, title: event.title })),
      };
    });

    scope.get<{ Querystring: { view?: string; q?: string; category?: string; offset?: string } }>('/api/console/missions', async (request) => {
      const viewer = await viewerFor(request, 'moderator');
      const view = request.query.view ?? 'active';
      if (view !== 'active' && view !== 'attention' && view !== 'history') throw new HttpError(400, 'Choose a mission list.');
      const offset = offsetFrom(request.query.offset);
      const search = typeof request.query.q === 'string' ? request.query.q.slice(0, 90) : '';
      const category = request.query.category ? categoryFrom(request.query.category) : undefined;
      const found = store.consoleMissions(guildId, {
        view, search, limit: consolePage + 1, offset, category,
        forumId: store.board(guildId)?.forumId ?? '',
      });
      const page = found.slice(0, consolePage);
      const people = await directory.people(peopleIds(page, false));
      const failures = sync.failures();
      return {
        items: page.map((mission) => ({ ...summary(mission, people, viewer.id), sync: syncInfo(mission, failures) })),
        hasMore: found.length > consolePage,
        offset,
      };
    });

    scope.get<{ Params: { id: string } }>('/api/console/missions/:id', async (request) => {
      const viewer = await viewerFor(request, 'moderator');
      const mission = memberMission(viewer, request.params.id);
      const events = store.history(guildId, mission.id, activityPage + 1, 0);
      const people = await directory.people([...peopleIds([mission], true), ...events.map((event) => event.userId)]);
      return {
        mission: detail(mission, people, viewer.id, viewer.access),
        currentBoard: true,
        sync: syncInfo(mission, sync.failures()),
        events: events.slice(0, activityPage).map((event) => eventView(event, people)),
        moreEvents: events.length > activityPage,
      };
    });

    scope.post<{ Params: { id: string } }>('/api/console/missions/:id/sync', async (request) => {
      const viewer = await viewerFor(request, 'moderator');
      const mission = memberMission(viewer, request.params.id);
      let queued = false;
      let latest = mission;
      try {
        latest = await sync.retryNow(guildId, mission.id);
      } catch {
        queued = true;
        latest = store.getMission(guildId, mission.id) ?? mission;
      }
      const people = await directory.people(peopleIds([latest], true));
      return {
        mission: detail(latest, people, viewer.id, viewer.access),
        sync: syncInfo(latest, sync.failures()),
        notice: queued ? 'The forum update failed again. Check the error below.' : 'The forum post is up to date.',
      };
    });

    scope.get('/api/console/sync', async (request) => {
      await viewerFor(request, 'moderator');
      const failures = sync.failures();
      return {
        items: store.pendingMissions(100, guildId, [], store.board(guildId)?.forumId ?? '').map((mission) => ({
          id: mission.id, title: mission.title, status: mission.status, category: mission.category, ...syncInfo(mission, failures),
        })),
      };
    });

    scope.get('/api/console/notifications', async (request) => {
      await viewerFor(request, 'moderator');
      return { outbox: store.outboxSummary(guildId, store.board(guildId)?.forumId ?? ''), optIns: store.preferenceCounts(guildId) };
    });

    scope.get('/api/console/board', async (request) => {
      await viewerFor(request, 'moderator');
      return { check: await directory.boardCheck(store.board(guildId)), health: options.health() };
    });

    scope.get('/api/console/maintenance', async (request) => {
      await requireMaintenance(request);
      return { files: await backupFiles() };
    });

    scope.post('/api/console/maintenance/backup', async (request) => {
      await requireMaintenance(request);
      const name = `gmc-backup-${stamp(new Date())}.sqlite`;
      await maintenance(() => store.backup(join(backups, name)));
      return { files: await backupFiles(), notice: `Backup ${name} created.` };
    });

    scope.post('/api/console/maintenance/export', async (request) => {
      await requireMaintenance(request);
      const name = `gmc-postgres-${stamp(new Date())}.sql`;
      await maintenance(() => writeFile(join(backups, name), store.exportPostgres(), { flag: 'wx', mode: 0o600 }));
      return { files: await backupFiles(), notice: `Export ${name} created.` };
    });

    scope.get<{ Params: { name: string } }>('/api/console/maintenance/files/:name', async (request, reply) => {
      await requireMaintenance(request);
      const { name } = request.params;
      if (!filePattern.test(name)) throw new HttpError(404, 'File not found.');
      const path = join(backups, name);
      try {
        if (!(await lstat(path)).isFile()) throw new HttpError(404, 'File not found.');
      } catch {
        throw new HttpError(404, 'File not found.');
      }
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-disposition', `attachment; filename="${name}"`);
      return reply.send(createReadStream(path));
    });
  });
}
