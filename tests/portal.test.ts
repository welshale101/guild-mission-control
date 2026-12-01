import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PermissionFlagsBits, PermissionsBitField, type Client } from 'discord.js';
import { readConfig } from '../src/config.js';
import { CATEGORIES, type Board, type Mission, type MissionInput } from '../src/domain.js';
import { createHttp } from '../src/http.js';
import { DiscordDirectory, type Access, type BoardCheck, type Directory, type Person, type Viewer } from '../src/portal/directory.js';
import { discordOAuth, type OAuth } from '../src/portal/oauth.js';
import { registerPortal } from '../src/portal/portal.js';
import { parseCookies, serializeCookie, sign, verify } from '../src/portal/session.js';
import { Store } from '../src/store.js';

const guildId = '200000000000000001';
const forumId = '200000000000000002';
const lead = '200000000000000003';
const pilot = '200000000000000004';
const gunner = '200000000000000005';
const moderator = '200000000000000006';
const operator = '200000000000000007';
const outsider = '200000000000000008';
const stranger = '200000000000000009';
const origin = 'http://localhost:3000';
const secret = 'x'.repeat(40);
const sessionPurpose = `gmc-session:${guildId}`;

const member: Access = { member: true, moderator: false, operator: false };
const accessFor: Record<string, Access> = {
  [lead]: member,
  [pilot]: member,
  [gunner]: member,
  [moderator]: { member: true, moderator: true, operator: false },
  [operator]: { member: true, moderator: true, operator: true },
  [outsider]: { member: false, moderator: false, operator: false },
};

class FakeDirectory implements Directory {
  applicationId() { return '200000000000000010'; }
  async viewer(userId: string): Promise<Viewer | null> {
    const access = accessFor[userId];
    return access ? { id: userId, name: `User ${userId.slice(-2)}`, avatarUrl: null, access } : null;
  }
  async people(ids: readonly string[]) {
    return new Map<string, Person>(ids.map((id) => [id, { id, name: `User ${id.slice(-2)}`, avatarUrl: null }]));
  }
  async boardCheck(board: Board | null): Promise<BoardCheck> {
    return { configured: Boolean(board), forum: null, controlPost: null, missingTags: [], missingPermissions: [], problems: [] };
  }
}

function setup(t: TestContext, options: { board?: boolean; publish?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gmc-portal-'));
  mkdirSync(join(root, 'web', 'public'), { recursive: true });
  mkdirSync(join(root, 'dist', 'public', 'assets'), { recursive: true });
  writeFileSync(join(root, 'web', 'public', 'index.html'), '<!doctype html><title>GMC</title>');
  writeFileSync(join(root, 'dist', 'public', 'assets', 'main.js'), 'console.log(1)');
  const store = new Store(':memory:');
  if (options.board !== false) {
    store.saveBoard({ guildId, forumId, controlThreadId: '200000000000000011', controlMessageId: '200000000000000012' });
  }
  let thread = 300000000000000000n;
  const synced: string[] = [];
  const sync = {
    async syncMission(_guild: string, id: string): Promise<Mission> {
      if (options.publish === false) throw new Error('The configured mission forum is unavailable.');
      const mission = store.getMission(guildId, id);
      if (!mission) throw new Error('missing');
      if (!mission.threadId) store.recordThread(guildId, id, String(thread++));
      store.markSynced(guildId, id, mission.revision);
      synced.push(id);
      return store.getMission(guildId, id) as Mission;
    },
    retryNow(guild: string, id: string) { return this.syncMission(guild, id); },
    failures: () => new Map(),
  };
  const identities: Record<string, string> = {};
  let challenge = '';
  const oauth: OAuth = {
    authorizeUrl: (input) => {
      challenge = input.challenge;
      return `https://discord.example/authorize?client_id=${input.clientId}&redirect_uri=${encodeURIComponent(input.redirectUri)}&state=${input.state}`;
    },
    identify: async ({ code, verifier }) => {
      assert.match(verifier, /^[a-zA-Z0-9_-]{43}$/);
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
      const id = identities[code];
      if (!id) throw new Error('bad code');
      return id;
    },
  };
  const app = createHttp(() => true);
  registerPortal(app, {
    config: { origin, clientSecret: 'client-secret', sessionSecret: secret },
    guildId,
    store,
    directory: new FakeDirectory(),
    oauth,
    sync,
    health: () => ({ discord: true, command: true, database: store.ping() }),
    dataDirectory: join(root, 'data'),
    rootDirectory: root,
    logger: { warn: () => {}, error: () => {} },
    syncWaitMs: 1000,
  });
  t.after(async () => {
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const cookie = (userId: string) => `gmc_session=${encodeURIComponent(sign(secret, sessionPurpose, { u: userId, exp: Date.now() + 60_000 }))}`;
  const get = (url: string, userId?: string) => app.inject({ method: 'GET', url, headers: userId ? { cookie: cookie(userId) } : {} });
  const send = (method: 'POST' | 'PUT', url: string, userId: string, payload: unknown = {}) => app.inject({
    method, url, payload: payload as Record<string, unknown>,
    headers: { cookie: cookie(userId), origin, 'x-gmc-request': '1' },
  });
  return { app, store, get, send, identities, synced, root, cookie };
}

const missionBody: MissionInput = {
  category: 'Combat',
  title: 'Supply convoy escort',
  description: 'Escort a supply convoy to the relay point.',
  startsAt: '2027-01-15T20:00:00.000Z',
  rally: 'Harbor Station',
  capacity: 3,
  slots: [{ name: 'Pilot', count: 1 }],
};

test('signed tokens reject tampering, other purposes and expiry; cookies parse safely', () => {
  const token = sign(secret, 'session', { u: lead, exp: Date.now() + 1000 });
  assert.equal(verify<{ exp: number; u: string }>(secret, 'session', token)?.u, lead);
  assert.equal(verify(secret, 'oauth', token), null);
  assert.equal(verify('y'.repeat(40), 'session', token), null);
  assert.equal(verify(secret, 'session', `${token}x`), null);
  assert.equal(verify(secret, 'session', token, Date.now() + 5000), null);
  const [body, mac] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ u: moderator, exp: Date.now() + 1000 })).toString('base64url');
  assert.equal(verify(secret, 'session', `${forged}.${mac}`), null);
  assert.ok(body);
  assert.deepEqual(parseCookies('a=1; b=%20x; a=2; bad; c=%E0%A4%A'), { a: '1', b: ' x' });
  assert.match(serializeCookie('n', 'v', { maxAgeSeconds: 60, secure: true }), /^n=v; Path=\/; Max-Age=60; HttpOnly; SameSite=Lax; Secure$/);
});

test('web portal settings are all-or-nothing, single-server and origin-only', () => {
  const base = { DISCORD_TOKEN: 'test-token', DISCORD_GUILD_ID: guildId };
  const web = { WEB_BASE_URL: 'https://missions.example.org', DISCORD_CLIENT_SECRET: 'abc', WEB_SESSION_SECRET: secret };
  assert.equal(readConfig(base).web, undefined);
  assert.equal(readConfig({ ...base, ...web }).web?.origin, 'https://missions.example.org');
  assert.equal(readConfig({ ...base, ...web, WEB_BASE_URL: 'http://localhost:3000' }).web?.origin, origin);
  assert.throws(() => readConfig({ ...base, WEB_BASE_URL: web.WEB_BASE_URL }), /DISCORD_CLIENT_SECRET, WEB_SESSION_SECRET/);
  assert.throws(() => readConfig({ DISCORD_TOKEN: 'test-token', ...web }), /DISCORD_GUILD_ID/);
  assert.throws(() => readConfig({ ...base, ...web, WEB_BASE_URL: 'http://missions.example.org' }), /https/);
  assert.throws(() => readConfig({ ...base, ...web, WEB_BASE_URL: 'https://example.org/gmc' }), /without a path/);
  assert.throws(() => readConfig({ ...base, ...web, WEB_SESSION_SECRET: 'short' }), /32 characters/);
  assert.throws(() => readConfig({ ...base, ...web, DISCORD_CLIENT_ID: 'app' }), /DISCORD_CLIENT_ID/);
  const dataDirectory = join(tmpdir(), 'gmc-config-test');
  assert.equal(readConfig({ ...base, SQLITE_PATH: join(dataDirectory, 'db.sqlite') }).dataDirectory, dataDirectory);
});

test('Discord OAuth sends an S256 challenge and the matching verifier', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const oauth = discordOAuth(async (input, init) => {
    calls.push({ url: String(input), init });
    return calls.length === 1
      ? Response.json({ access_token: 'test-access-token', token_type: 'Bearer' })
      : Response.json({ id: lead });
  });
  const app = { clientId: guildId, redirectUri: `${origin}/auth/callback` };
  const authorization = new URL(oauth.authorizeUrl({ ...app, state: 'state', challenge: 'challenge' }));
  assert.equal(authorization.searchParams.get('prompt'), 'consent');
  assert.equal(authorization.searchParams.get('scope'), 'identify');
  assert.equal(authorization.searchParams.get('code_challenge'), 'challenge');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(await oauth.identify({ ...app, clientSecret: 'test-client-secret', code: 'auth-code', verifier: 'verified' }), lead);
  assert.equal((calls[0]?.init?.body as URLSearchParams).get('code_verifier'), 'verified');
  assert.equal(calls[0]?.init?.redirect, 'error');
  assert.equal(new Headers(calls[1]?.init?.headers).get('authorization'), 'Bearer test-access-token');
});

test('a configured but unavailable Discord forum cannot fall back to server permissions', async () => {
  let board: Board | null = null;
  const permissions = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageThreads, PermissionFlagsBits.ManageGuild,
  ]);
  const guild = {
    available: true,
    members: { fetch: async () => ({
      id: pilot, user: { username: 'Pilot', bot: false }, permissions, displayAvatarURL: () => null,
    }) },
    channels: { fetch: async () => null },
  };
  const client = { isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } } as unknown as Client;
  const directory = new DiscordDirectory(client, guildId, () => board);
  assert.equal((await directory.viewer(pilot))?.access.member, true);
  board = { guildId, forumId, controlThreadId: lead, controlMessageId: moderator };
  assert.deepEqual((await directory.viewer(pilot))?.access, { member: false, moderator: false, operator: false });
});

test('Discord sign-in checks state and server membership before issuing a session', async (t) => {
  const { app, identities } = setup(t);
  const login = await app.inject('/auth/login');
  assert.equal(login.statusCode, 302);
  const location = new URL(String(login.headers.location));
  assert.equal(location.searchParams.get('redirect_uri'), `${origin}/auth/callback`);
  const state = location.searchParams.get('state') ?? '';
  const stateCookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  assert.match(stateCookie, /^gmc_oauth=/);

  const wrong = await app.inject({ url: `/auth/callback?code=c1&state=other`, headers: { cookie: stateCookie } });
  assert.equal(wrong.headers.location, '/#/signin?error=state');
  const wrongIssuer = await app.inject({ url: `/auth/callback?code=c1&state=${state}&iss=https%3A%2F%2Fother.example`, headers: { cookie: stateCookie } });
  assert.equal(wrongIssuer.headers.location, '/#/signin?error=state');
  identities.c2 = stranger;
  const notMember = await app.inject({ url: `/auth/callback?code=c2&state=${state}`, headers: { cookie: stateCookie } });
  assert.equal(notMember.headers.location, '/#/signin?error=member');
  identities.c3 = outsider;
  const noAccess = await app.inject({ url: `/auth/callback?code=c3&state=${state}`, headers: { cookie: stateCookie } });
  assert.equal(noAccess.headers.location, '/#/signin?error=access');
  identities.c4 = pilot;
  const ok = await app.inject({ url: `/auth/callback?code=c4&state=${state}`, headers: { cookie: stateCookie } });
  assert.equal(ok.headers.location, '/');
  const cookies = ([] as string[]).concat(ok.headers['set-cookie'] ?? []);
  const session = cookies.find((value) => value.startsWith('gmc_session='))?.split(';')[0] ?? '';
  assert.ok(session);
  const me = await app.inject({ url: '/api/session', headers: { cookie: session } });
  assert.equal(me.json().viewer.id, pilot);
  assert.deepEqual(me.json().categories, [...CATEGORIES]);
  assert.deepEqual((await app.inject('/api/session')).json(), { signedIn: false });
  const logout = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: session, origin, 'x-gmc-request': '1' } });
  assert.equal(logout.statusCode, 204);
  assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
});

test('the site and API require a session, a same-origin header and forum access', async (t) => {
  const { app, get, send, cookie } = setup(t);
  const page = await app.inject('/');
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['content-security-policy']), /script-src 'self'/);
  assert.equal((await app.inject('/assets/main.js')).statusCode, 200);
  assert.equal((await app.inject('/assets/..%2Fsecret.js')).statusCode, 404);
  assert.equal((await get('/api/missions')).statusCode, 401);
  assert.equal((await get('/api/missions', outsider)).statusCode, 403);
  assert.equal((await get('/api/missions', pilot)).statusCode, 200);
  assert.equal((await get('/api/nothing', pilot)).statusCode, 404);
  const noHeader = await app.inject({ method: 'POST', url: '/api/missions', payload: missionBody, headers: { cookie: cookie(lead), origin } });
  assert.equal(noHeader.statusCode, 403);
  const crossSite = await app.inject({ method: 'POST', url: '/api/missions', payload: missionBody, headers: { origin: 'https://evil.example', 'x-gmc-request': '1' } });
  assert.equal(crossSite.statusCode, 403);
  assert.equal((await send('POST', '/api/missions', outsider, missionBody)).statusCode, 403);
});

test('members post, join, leave and close missions through the API with the bot rules', async (t) => {
  const { get, send, synced } = setup(t);
  const created = await send('POST', '/api/missions', lead, missionBody);
  assert.equal(created.statusCode, 200, created.body);
  const mission = created.json().mission;
  assert.equal(created.json().notice, 'Mission posted.');
  assert.match(mission.id, /^\d{17,20}$/);
  assert.ok(mission.published);
  assert.deepEqual(mission.seats.map((seat: { label: string; count: number }) => [seat.label, seat.count]), [['Pilot', 1], ['General', 2]]);
  assert.equal(mission.viewer.isLead, true);
  assert.deepEqual(mission.viewer.nextStatuses.map((option: { status: string }) => option.status), ['in_progress', 'completed', 'cancelled']);
  const id = mission.id as string;

  const list = (await get('/api/missions?view=active', pilot)).json();
  assert.deepEqual(list.items.map((item: { id: string }) => item.id), [id]);
  assert.equal(list.items[0].lead.name, 'User 03');

  const bad = await send('POST', '/api/missions', lead, { ...missionBody, capacity: 1, slots: [{ name: 'Pilot', count: 2 }] });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /crew capacity/);
  assert.equal((await send('POST', '/api/missions', lead, { ...missionBody, category: 'Racing' })).statusCode, 400);

  assert.equal((await send('POST', `/api/missions/${id}/join`, lead, { role: null })).json().error, 'As mission lead, you already have a seat.');
  const joined = await send('POST', `/api/missions/${id}/join`, pilot, { role: 'pilot' });
  assert.equal(joined.json().mission.viewer.seat, 'Pilot');
  assert.equal(joined.json().mission.crew[0].name, 'User 04');
  assert.match((await send('POST', `/api/missions/${id}/join`, gunner, { role: 'Pilot' })).json().error, /Pilot seats are filled/);
  assert.equal((await send('POST', `/api/missions/${id}/join`, gunner, { role: null })).statusCode, 200);
  assert.equal((await send('POST', `/api/missions/${id}/leave`, moderator)).json().error, 'You have no crew seat to release.');

  const pilotView = (await get(`/api/missions/${id}`, pilot)).json().mission;
  assert.equal(pilotView.viewer.canLeave, true);
  assert.equal(pilotView.viewer.canManage, false);
  assert.equal((await send('POST', `/api/missions/${id}/status`, pilot, { status: 'cancelled' })).statusCode, 403);
  assert.equal((await send('POST', `/api/missions/${id}/assistance`, moderator, { note: 'Need help' })).statusCode, 400);
  const assist = await send('POST', `/api/missions/${id}/assistance`, pilot, { note: 'Need reinforcements at the relay point' });
  assert.equal(assist.json().mission.assistance, 'Need reinforcements at the relay point');
  const alerts = (await get('/api/missions?view=active', gunner)).json().alerts;
  assert.equal(alerts[0].note, 'Need reinforcements at the relay point');
  assert.equal(alerts[0].who.id, pilot);

  assert.equal((await send('POST', `/api/missions/${id}/leave`, pilot)).json().notice, 'Crew seat released.');
  assert.deepEqual((await get('/api/missions?view=mine', pilot)).json().items.map((item: { relation: string }) => item.relation), ['former']);
  const started = await send('POST', `/api/missions/${id}/status`, lead, { status: 'in_progress' });
  assert.deepEqual(started.json().mission.viewer.nextStatuses.map((option: { status: string }) => option.status), ['completed', 'cancelled']);
  assert.equal((await send('POST', `/api/missions/${id}/join`, pilot, { role: null })).json().error, 'Join crew while the mission is recruiting.');
  const closed = await send('POST', `/api/missions/${id}/status`, moderator, { status: 'completed' });
  assert.equal(closed.json().mission.status, 'completed');
  assert.equal((await send('POST', `/api/missions/${id}/status`, moderator, { status: 'cancelled' })).json().error, 'That status change is unavailable.');
  assert.deepEqual((await get('/api/missions?view=history', gunner)).json().items.map((item: { id: string }) => item.id), [id]);
  assert.deepEqual((await get('/api/missions?view=active', gunner)).json().items, []);

  const activity = (await get(`/api/missions/${id}/activity`, gunner)).json();
  assert.deepEqual(activity.events.slice(0, 3).map((event: { label: string; detail: string }) => [event.label, event.detail]), [
    ['Updated mission status', 'Completed'], ['Updated mission status', 'In Progress'], ['Left crew', 'Pilot'],
  ]);
  assert.equal(synced.length, 7);
});

test('unpublished missions stay with their crew and saves report a queued forum update', async (t) => {
  const { get, send } = setup(t, { publish: false });
  const created = await send('POST', '/api/missions', lead, missionBody);
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().notice, 'Mission posted. The forum update will retry automatically.');
  const id = created.json().mission.id as string;
  assert.equal((await get(`/api/missions/${id}`, lead)).statusCode, 200);
  assert.equal((await get(`/api/missions/${id}`, pilot)).statusCode, 404);
  assert.equal((await get(`/api/missions/${id}`, moderator)).statusCode, 200);
  assert.deepEqual((await get('/api/missions?view=active', pilot)).json().items, []);
  assert.equal((await get('/api/missions/not-a-mission', pilot)).statusCode, 404);
});

test('the portal filters board, recruiting status, and availability before paging', async (t) => {
  const { get, store } = setup(t);
  const make = (id: string, targetForum = forumId) => {
    store.createMission({ guildId, userId: lead }, targetForum, { ...missionBody, capacity: 1, slots: [] }, id);
    store.recordThread(guildId, id, id);
  };
  const eligible = '500000000000000000';
  make(eligible);
  for (let n = 1n; n <= 16n; n++) {
    const id = String(500000000000000000n + n);
    make(id);
    store.join({ guildId, userId: pilot }, id, null);
  }
  const inProgress = '500000000000000017';
  make(inProgress);
  store.setStatus({ guildId, userId: lead }, inProgress, 'in_progress');
  const oldForumMission = '500000000000000018';
  make(oldForumMission, '200000000000000097');
  const recruiting = await get('/api/missions?view=active&status=open&hasSpace=1', pilot);
  assert.deepEqual(recruiting.json().items.map((item: Mission) => item.id), [eligible]);
  assert.equal(recruiting.json().hasMore, false);
  const started = await get('/api/missions?view=active&status=in_progress', pilot);
  assert.deepEqual(started.json().items.map((item: Mission) => item.id), [inProgress]);
  assert.equal((await get('/api/missions?view=history&status=open', pilot)).statusCode, 400);
  assert.equal((await get(`/api/console/missions/${oldForumMission}`, moderator)).statusCode, 404);
});

test('a server without a bound board reports setup instead of accepting missions', async (t) => {
  const { get, send } = setup(t, { board: false });
  assert.deepEqual((await get('/api/missions', pilot)).json().items, []);
  const created = await send('POST', '/api/missions', lead, missionBody);
  assert.equal(created.statusCode, 409);
  assert.match(created.json().error, /gmc-setup/);
  assert.equal((await get('/api/session', pilot)).json().board.configured, false);
});

test('profiles and notification preferences belong to the signed-in member', async (t) => {
  const { get, send } = setup(t);
  assert.equal((await get('/api/me/profile', pilot)).json().profile, null);
  assert.equal((await send('PUT', '/api/me/profile', pilot, { handle: ' ', ships: '', roles: '' })).statusCode, 400);
  const saved = await send('PUT', '/api/me/profile', pilot, { handle: 'Wayfinder', ships: 'Mining rig', roles: 'Mining' });
  assert.deepEqual(saved.json().profile, { handle: 'Wayfinder', ships: 'Mining rig', roles: 'Mining' });
  assert.equal((await get('/api/me/profile', gunner)).json().profile, null);
  assert.equal((await send('PUT', '/api/me/preferences', pilot, { newMissions: 'yes' })).statusCode, 400);
  const prefs = await send('PUT', '/api/me/preferences', pilot, { newMissions: true, missionUpdates: false, assistance: true });
  assert.deepEqual(prefs.json().preferences, { newMissions: true, missionUpdates: false, assistance: true });
  const partial = await send('PUT', '/api/me/preferences', pilot, { missionUpdates: true });
  assert.deepEqual(partial.json().preferences, { newMissions: true, missionUpdates: true, assistance: true });
  assert.equal((await send('PUT', '/api/me/preferences', pilot, { unknown: true })).statusCode, 400);
  assert.deepEqual((await get('/api/me/preferences', gunner)).json().preferences, { newMissions: false, missionUpdates: false, assistance: false });
});

test('the staff console is limited to moderators and maintenance to operators', async (t) => {
  const { app, store, get, send, root } = setup(t);
  await send('PUT', '/api/me/preferences', gunner, { newMissions: true, missionUpdates: true, assistance: false });
  const id = (await send('POST', '/api/missions', lead, missionBody)).json().mission.id as string;
  await send('POST', `/api/missions/${id}/assistance`, lead, { note: 'Need a medic' });

  assert.equal((await get('/api/console/overview', pilot)).statusCode, 403);
  const overview = (await get('/api/console/overview', moderator)).json();
  assert.deepEqual(overview.health, { discord: true, command: true, database: true, board: true });
  assert.equal(overview.counts.open, 1);
  assert.equal(overview.counts.assistance, 1);
  assert.equal(overview.optIns.newMissions, 1);
  assert.equal(overview.recent[0].label, 'Requested assistance');

  const attention = (await get('/api/console/missions?view=attention', moderator)).json();
  assert.deepEqual(attention.items.map((item: { id: string }) => item.id), [id]);
  assert.deepEqual((await get('/api/console/missions?view=active&q=escort', moderator)).json().items.length, 1);
  assert.deepEqual((await get('/api/console/missions?view=active&q=100%25', moderator)).json().items, []);
  const inspect = (await get(`/api/console/missions/${id}`, moderator)).json();
  assert.equal(inspect.currentBoard, true);
  assert.equal(inspect.sync.pending, false);
  assert.equal(inspect.mission.viewer.canManage, true);
  assert.equal((await send('POST', `/api/console/missions/${id}/sync`, moderator)).json().notice, 'The forum post is up to date.');

  assert.equal((await get('/api/console/maintenance', moderator)).statusCode, 403);
  assert.deepEqual((await get('/api/console/maintenance', operator)).json().files, []);
  const backup = await send('POST', '/api/console/maintenance/backup', operator);
  assert.equal(backup.statusCode, 200, backup.body);
  const exported = await send('POST', '/api/console/maintenance/export', operator);
  const files = exported.json().files as { name: string; kind: string }[];
  assert.deepEqual(files.map((file) => file.kind).sort(), ['PostgreSQL export', 'SQLite backup']);
  const sql = files.find((file) => file.kind === 'PostgreSQL export');
  const download = await get(`/api/console/maintenance/files/${sql?.name}`, operator);
  assert.equal(download.statusCode, 200);
  assert.match(download.body, /INSERT INTO missions/);
  assert.equal((await get('/api/console/maintenance/files/..%2F..%2Fetc%2Fpasswd', operator)).statusCode, 404);
  assert.equal((await get(`/api/console/maintenance/files/${sql?.name}`, moderator)).statusCode, 403);
  const foreignGuild = '200000000000000098';
  store.setProfile(foreignGuild, operator, { handle: 'Different guild member', ships: '', roles: '' });
  assert.equal((await get('/api/console/maintenance', operator)).statusCode, 409);
  assert.equal((await send('POST', '/api/console/maintenance/backup', operator)).statusCode, 409);
  assert.equal((await send('POST', '/api/console/maintenance/export', operator)).statusCode, 409);
  assert.equal((await get(`/api/console/maintenance/files/${sql?.name}`, operator)).statusCode, 409);
  assert.ok(root);
  await app.close();
});
