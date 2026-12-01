import { api, query } from './api.js';
import { clear, h, icon, type Child } from './dom.js';
import { ago, bytes, fullWhen, stamp, when } from './format.js';
import type { Context } from './main.js';
import { activityLog } from './mission.js';
import type { BackupFile, BoardCheck, ConsoleList, ConsoleMission, MissionDetail, OptIns, Outbox, Overview, Saved, SyncInfo, SyncItem } from './types.js';
import { avatar, busy, dialog, empty, errorPanel, loading, statusBadge, toast } from './ui.js';

type Page = 'overview' | 'missions' | 'sync' | 'notifications' | 'board' | 'maintenance';

function layout(context: Context, page: Page, content: Child): HTMLElement {
  const links: [Page, string, string][] = [
    ['overview', 'Overview', '#/console'],
    ['missions', 'Missions', '#/console/missions'],
    ['sync', 'Forum sync', '#/console/sync'],
    ['notifications', 'Notifications', '#/console/notifications'],
    ['board', 'Board setup', '#/console/board'],
  ];
  if (context.viewer.operator) links.push(['maintenance', 'Maintenance', '#/console/maintenance']);
  return h('div', { class: 'console' },
    h('nav', { class: 'console-nav', 'aria-label': 'Staff console' },
      h('div', { class: 'eyebrow' }, 'Staff console'),
      links.map(([key, label, href]) => h('a', { href, class: key === page ? 'console-link console-link-on' : 'console-link', 'aria-current': key === page ? 'page' : null }, label)),
      h('div', { class: 'console-role muted' }, context.viewer.operator ? 'Manage Server · Manage Threads' : 'Manage Threads'),
    ),
    h('div', { class: 'console-main' }, content),
  );
}

function healthCard(label: string, ok: boolean, good: string, bad: string, note: string): HTMLElement {
  return h('div', { class: ok ? 'stat health-ok' : 'stat health-bad' },
    h('div', { class: 'stat-label' }, label),
    h('div', { class: 'stat-value-text' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), ok ? good : bad),
    h('div', { class: 'muted small' }, note),
  );
}

function countCard(value: number, label: string, alert = false): HTMLElement {
  return h('div', { class: alert && value ? 'stat stat-alert' : 'stat' }, h('div', { class: 'stat-value' }, String(value)), h('div', { class: 'stat-label' }, label));
}

function syncState(item: SyncInfo): HTMLElement {
  if (item.error && item.retryAt) return h('span', { class: 'badge badge-warn' }, `Retry ${ago(item.retryAt)}`);
  if (item.error) return h('span', { class: 'badge badge-error' }, 'Failed');
  if (!item.hasThread) return h('span', { class: 'badge badge-muted' }, 'Not published');
  if (item.pending) return h('span', { class: 'badge badge-muted' }, 'Queued');
  return h('span', { class: 'badge badge-muted' }, 'Synced');
}

function retryButton(id: string, after: () => void): HTMLElement {
  return h('button', {
    class: 'button button-secondary button-small', type: 'button',
    onClick: (event: Event) => busy(event.currentTarget as HTMLButtonElement, async () => {
      const result = await api<{ notice: string }>(`/api/console/missions/${id}/sync`, { method: 'POST' });
      toast(result.notice, result.notice.startsWith('The forum post is up') ? 'info' : 'error');
      after();
    }),
  }, icon('refresh', 14), 'Retry now');
}

function syncTable(items: SyncItem[], after: () => void): HTMLElement {
  if (!items.length) return empty('Every mission is published and up to date.');
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, h('th', null, 'Mission'), h('th', null, 'Revision'), h('th', null, 'Attempts'), h('th', null, 'State'), h('th', null, h('span', { class: 'visually-hidden' }, 'Action')))),
    h('tbody', null, items.map((item) => h('tr', null,
      h('td', null, h('a', { href: `#/console/missions/${item.id}`, class: 'strong' }, item.title),
        item.error ? h('div', { class: 'error-text' }, item.error) : h('div', { class: 'muted small' }, item.hasThread ? 'Card update pending' : 'Waiting for its forum post')),
      h('td', { class: 'mono' }, `${item.revision} / ${item.syncedRevision}`),
      h('td', { class: 'mono' }, String(item.attempts)),
      h('td', null, syncState(item)),
      h('td', { class: 'align-end' }, retryButton(item.id, after)),
    ))),
  ));
}

function outboxPanel(outbox: Outbox, optIns: OptIns): HTMLElement {
  return h('section', { class: 'panel', 'aria-label': 'Direct message outbox' },
    h('h2', { class: 'panel-title' }, 'Direct message outbox'),
    h('dl', { class: 'kv' },
      h('div', null, h('dt', null, 'New missions'), h('dd', null, String(outbox.newMissions))),
      h('div', null, h('dt', null, 'Mission updates'), h('dd', null, String(outbox.missionUpdates))),
      h('div', null, h('dt', null, 'Assistance requests'), h('dd', null, String(outbox.assistance))),
    ),
    h('p', { class: 'note' }, outbox.total
      ? `${outbox.total} queued. Oldest due ${outbox.oldestDue ? ago(outbox.oldestDue) : 'now'}. ${outbox.retrying} retrying after a Discord error. Messages to members who block DMs are dropped; board actions continue.`
      : 'No direct messages are waiting. Messages to members who block DMs are dropped; board actions continue.'),
    h('div', { class: 'muted small' }, `Members opted in · New ${optIns.newMissions} · Updates ${optIns.missionUpdates} · Assistance ${optIns.assistance}`),
  );
}

async function overview(root: HTMLElement, context: Context): Promise<void> {
  clear(root, layout(context, 'overview', loading('Loading overview')));
  let data: Overview;
  try {
    data = await api<Overview>('/api/console/overview');
  } catch (error) {
    clear(root, layout(context, 'overview', errorPanel(error, () => { void overview(root, context); })));
    return;
  }
  if (!context.current()) return;
  const refresh = () => { void overview(root, context); };
  const { health, counts } = data;
  clear(root, layout(context, 'overview', [
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Overview'), h('p', { class: 'muted page-sub' }, 'Guild Mission Control · single-server mode')),
      h('span', { class: health.discord && health.command && health.database ? 'pill pill-ok' : 'pill pill-bad' },
        h('span', { class: 'dot', 'aria-hidden': 'true' }), health.discord && health.command && health.database ? 'Ready' : 'Not ready')),
    h('div', { class: 'stat-grid' },
      healthCard('Discord gateway', health.discord, 'Connected', 'Disconnected', 'Guilds intent only'),
      healthCard('/gmc-setup command', health.command, 'Registered', 'Not registered', 'Guild scope'),
      healthCard('SQLite database', health.database, 'Responding', 'Not responding', 'WAL journaling'),
      healthCard('Mission forum', health.board, 'Bound', 'Not set up', health.board ? 'See Board setup for details' : 'Run /gmc-setup in Discord'),
    ),
    h('div', { class: 'stat-grid stat-grid-tight' },
      countCard(counts.open + counts.inProgress, 'Active missions'),
      countCard(counts.open, 'Recruiting'),
      countCard(counts.inProgress, 'In progress'),
      countCard(counts.assistance, 'Assistance open', true),
      countCard(counts.unsynced, 'Awaiting forum sync', true),
      countCard(counts.queuedMessages, 'DMs queued'),
    ),
    h('div', { class: 'columns' },
      h('div', { class: 'column-main' },
        h('section', { class: 'panel', 'aria-label': 'Forum sync queue' },
          h('div', { class: 'panel-head' }, h('h2', { class: 'panel-title' }, 'Forum sync queue'), h('span', { class: 'muted small' }, 'The bot sweeps every 15 s')),
          syncTable(data.sync, refresh)),
        h('section', { class: 'panel', 'aria-label': 'Recent activity' },
          h('h2', { class: 'panel-title' }, 'Recent activity'),
          data.recent.length ? h('ol', { class: 'events' }, data.recent.map((event) => h('li', { class: 'event' },
            h('time', { class: 'event-time', datetime: event.at }, stamp(event.at)),
            h('span', { class: 'event-text' }, h('strong', null, event.who.name), ` ${event.label.toLowerCase()}`,
              event.detail && event.kind !== 'created' ? ` · ${event.detail}` : '',
              h('span', { class: 'muted' }, ' · '), h('a', { href: `#/console/missions/${event.missionId}` }, event.title)),
          ))) : empty('No mission activity yet.'),
        ),
      ),
      h('aside', { class: 'column-side' },
        outboxPanel(data.outbox, data.optIns),
        h('section', { class: 'panel', 'aria-label': 'Last 30 days' },
          h('h2', { class: 'panel-title' }, 'Last 30 days'),
          h('p', null, `${counts.closedRecently} missions completed or cancelled.`),
          h('a', { href: '#/console/missions?view=history' }, 'Open mission history')),
        context.viewer.operator ? h('section', { class: 'panel', 'aria-label': 'Maintenance' },
          h('h2', { class: 'panel-title' }, 'Maintenance'),
          h('p', { class: 'muted' }, 'Create SQLite backups and PostgreSQL exports, then download them.'),
          h('a', { class: 'button button-secondary', href: '#/console/maintenance' }, 'Open maintenance')) : null,
      ),
    ),
  ]));
}

function inspector(data: ConsoleMission, context: Context, after: () => void): HTMLElement {
  const mission: MissionDetail = data.mission;
  const update = (status: string, label: string) => (event: Event) => busy(event.currentTarget as HTMLButtonElement, async () => {
    const confirmed = await dialog({
      title: `${label}?`,
      body: status === 'in_progress' ? 'Recruiting stops. Current crew members can still release their seats.' : 'The mission closes and moves to Mission History. This cannot be undone.',
      confirm: label,
      danger: status === 'cancelled',
    });
    if (!confirmed) return;
    const result = await api<Saved>(`/api/missions/${mission.id}/status`, { method: 'POST', body: { status } });
    toast(result.notice);
    after();
  });
  return h('aside', { class: 'inspector panel', 'aria-label': 'Mission inspector' },
    h('div', { class: 'card-top' }, h('span', { class: 'category' }, mission.category), statusBadge(mission.status, mission.statusLabel)),
    h('h2', { class: 'inspector-title' }, mission.title),
    h('div', { class: 'mono muted small' }, `Mission ${mission.id}`),
    mission.assistance ? h('div', { class: 'alert-box' }, h('strong', null, mission.status === 'open' || mission.status === 'in_progress' ? 'Assistance requested' : 'Last assistance request'), h('p', null, mission.assistance)) : null,
    h('dl', { class: 'facts' },
      h('div', null, h('dt', null, 'Mission lead'), h('dd', null, mission.lead.name)),
      h('div', null, h('dt', null, 'Start time'), h('dd', null, when(mission.startsAt))),
      h('div', null, h('dt', null, 'Rally point'), h('dd', null, mission.rally || 'Set in the thread')),
      h('div', null, h('dt', null, 'Crew'), h('dd', null, `${mission.filled} of ${mission.capacity} seats`)),
    ),
    !data.currentBoard ? h('div', { class: 'note' }, 'This mission belongs to a forum that is no longer bound. Its forum post is not updated.') : null,
    h('div', { class: data.sync.error ? 'sync-box sync-box-error' : 'sync-box' },
      h('div', { class: 'sync-line' }, h('strong', null, 'Forum post'), syncState(data.sync)),
      h('div', { class: 'muted small' }, `Revision ${data.sync.revision} · synced ${data.sync.syncedRevision}`),
      data.sync.error ? h('p', { class: 'error-text' }, data.sync.error) : null,
      h('div', { class: 'row' },
        mission.threadUrl ? h('a', { class: 'link-external', href: mission.threadUrl, target: '_blank', rel: 'noopener' }, 'Open forum post', icon('external', 14)) : null,
        data.sync.pending && data.currentBoard ? retryButton(mission.id, after) : null,
      ),
    ),
    h('div', null,
      h('div', { class: 'eyebrow' }, 'Crew roster'),
      h('ul', { class: 'roster' },
        h('li', null, avatar(mission.lead), h('span', null, mission.lead.name), h('span', { class: 'muted' }, 'Mission lead')),
        mission.crew.map((member) => h('li', null, avatar(member), h('span', null, member.name), h('span', { class: 'muted' }, member.role ?? 'General seat'))),
      ),
    ),
    mission.viewer.nextStatuses.length && data.currentBoard ? h('div', { class: 'row' }, mission.viewer.nextStatuses.map((option) => h('button', {
      class: option.status === 'cancelled' ? 'button button-danger-outline' : option.status === 'completed' ? 'button button-primary' : 'button button-secondary',
      type: 'button', onClick: update(option.status, option.label),
    }, option.label))) : null,
    h('a', { href: `#/mission/${mission.id}`, class: 'small' }, 'Open the member view of this mission'),
    activityLog(mission.id, { events: data.events, more: data.moreEvents }),
  );
}

const consoleFilters = { view: 'active' as 'active' | 'attention' | 'history', q: '', category: '' };

async function missions(root: HTMLElement, context: Context, selectedId: string | null, params: URLSearchParams): Promise<void> {
  const requestedView = params.get('view');
  if (requestedView === 'active' || requestedView === 'attention' || requestedView === 'history') consoleFilters.view = requestedView;
  const tableSlot = h('div');
  const inspectorSlot = h('div', { class: 'column-side' });
  const more = h('div', { class: 'more' });
  let offset = 0;
  let requestId = 0;
  const loaded = new Set<string>();
  const rows: HTMLElement[] = [];

  async function loadInspector(): Promise<void> {
    if (!selectedId) {
      clear(inspectorSlot, h('div', { class: 'panel muted' }, 'Select a mission to inspect its crew, forum post and activity.'));
      return;
    }
    clear(inspectorSlot, loading('Loading mission'));
    try {
      const data = await api<ConsoleMission>(`/api/console/missions/${encodeURIComponent(selectedId)}`);
      if (context.current()) clear(inspectorSlot, inspector(data, context, () => { void missions(root, context, selectedId, new URLSearchParams()); }));
    } catch (error) {
      clear(inspectorSlot, errorPanel(error));
    }
  }

  async function load(reset: boolean): Promise<void> {
    const id = ++requestId;
    const isCurrent = () => context.current() && id === requestId;
    if (reset) {
      offset = 0;
      rows.length = 0;
      loaded.clear();
      clear(tableSlot, loading('Loading missions'));
      clear(more);
    }
    const pageOffset = offset;
    try {
      const data = await api<ConsoleList>(`/api/console/missions${query({ view: consoleFilters.view, q: consoleFilters.q, category: consoleFilters.category, offset: pageOffset })}`);
      if (!isCurrent()) return;
      offset = data.offset + data.items.length;
      const newItems = data.items.filter((item) => !loaded.has(item.id));
      for (const item of newItems) loaded.add(item.id);
      rows.push(...newItems.map((item) => h('tr', { class: item.id === selectedId ? 'row-selected' : '' },
        h('td', null, h('a', { href: `#/console/missions/${item.id}`, class: 'strong', 'aria-current': item.id === selectedId ? 'true' : null }, item.title),
          h('div', { class: 'muted small' }, `${item.category} · ${item.lead.name}`)),
        h('td', { class: 'nowrap' }, when(item.startsAt)),
        h('td', { class: 'mono' }, `${item.filled}/${item.capacity}`),
        h('td', { class: 'nowrap' }, statusBadge(item.status, item.statusLabel), item.assistance ? h('span', { class: 'badge badge-alert' }, 'Assist') : null),
        h('td', { class: 'nowrap' }, syncState(item.sync)),
      )));
      clear(tableSlot, rows.length ? h('div', { class: 'table-wrap panel panel-flush' }, h('table', { class: 'table' },
        h('thead', null, h('tr', null, h('th', null, 'Mission'), h('th', null, 'Start'), h('th', null, 'Crew'), h('th', null, 'Status'), h('th', null, 'Forum post'))),
        h('tbody', null, rows),
      )) : empty(consoleFilters.view === 'history' ? 'No closed missions match.' : 'No missions match.'));
      clear(more, data.hasMore ? h('button', {
        class: 'button button-secondary', type: 'button',
        onClick: (event: Event) => busy(event.currentTarget as HTMLButtonElement, () => load(false)),
      }, 'Load more') : null);
    } catch (error) {
      if (!isCurrent()) return;
      const target = pageOffset ? more : tableSlot;
      clear(target, errorPanel(error, () => { void load(false); }));
    }
  }

  const search = h('input', { type: 'search', placeholder: 'Search title or mission ID', value: consoleFilters.q, 'aria-label': 'Search missions' });
  let timer: number | undefined;
  search.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (!context.current() || !root.contains(search)) return;
      consoleFilters.q = search.value.trim();
      void load(true);
    }, 300);
  });
  const category = h('select', { 'aria-label': 'Category', onChange: (event: Event) => { consoleFilters.category = (event.target as HTMLSelectElement).value; void load(true); } },
    h('option', { value: '' }, 'All categories'),
    context.categories.map((name) => h('option', { value: name, selected: consoleFilters.category === name }, name)));

  const views: [typeof consoleFilters.view, string][] = [['active', 'Active'], ['attention', 'Needs attention'], ['history', 'History']];
  const viewButtons = h('div', { class: 'chips', role: 'group', 'aria-label': 'Mission list' }, views.map(([value, label]) => h('button', {
    type: 'button', class: consoleFilters.view === value ? 'chip-button chip-on' : 'chip-button', 'aria-pressed': String(consoleFilters.view === value),
    onClick: () => { consoleFilters.view = value; void missions(root, context, selectedId, new URLSearchParams()); },
  }, label)));

  clear(root, layout(context, 'missions', [
    h('div', { class: 'page-head' }, h('h1', null, 'Missions'), h('div', { class: 'toolbar' }, search, category)),
    viewButtons,
    h('div', { class: 'columns' }, h('div', { class: 'column-main' }, tableSlot, more), inspectorSlot),
  ]));
  await Promise.all([load(true), loadInspector()]);
}

async function syncPage(root: HTMLElement, context: Context): Promise<void> {
  clear(root, layout(context, 'sync', loading('Loading forum sync')));
  try {
    const data = await api<{ items: SyncItem[] }>('/api/console/sync');
    if (!context.current()) return;
    clear(root, layout(context, 'sync', [
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Forum sync'),
        h('p', { class: 'muted page-sub' }, 'Missions whose forum post is missing or behind the latest change. The bot retries failures with increasing delays up to 5 minutes.'))),
      h('section', { class: 'panel panel-flush' }, syncTable(data.items, () => { void syncPage(root, context); })),
      h('div', { class: 'panel note' }, 'A moderator lock pauses card updates until the post is unlocked. If a category tag or the forum itself is missing, rerun /gmc-setup in Discord.'),
    ]));
  } catch (error) {
    clear(root, layout(context, 'sync', errorPanel(error, () => { void syncPage(root, context); })));
  }
}

async function notificationsPage(root: HTMLElement, context: Context): Promise<void> {
  clear(root, layout(context, 'notifications', loading('Loading notifications')));
  try {
    const data = await api<{ outbox: Outbox; optIns: OptIns }>('/api/console/notifications');
    if (!context.current()) return;
    clear(root, layout(context, 'notifications', [
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Notifications'),
        h('p', { class: 'muted page-sub' }, 'Direct messages wait in the outbox until their mission has a forum post. Failed deliveries retry up to five times.'))),
      h('div', { class: 'stat-grid stat-grid-tight' },
        countCard(data.outbox.total, 'Queued'),
        countCard(data.outbox.retrying, 'Retrying', true),
        countCard(data.optIns.newMissions, 'Opted in · new missions'),
        countCard(data.optIns.missionUpdates, 'Opted in · updates'),
        countCard(data.optIns.assistance, 'Opted in · assistance'),
      ),
      outboxPanel(data.outbox, data.optIns),
    ]));
  } catch (error) {
    clear(root, layout(context, 'notifications', errorPanel(error, () => { void notificationsPage(root, context); })));
  }
}

async function boardPage(root: HTMLElement, context: Context): Promise<void> {
  clear(root, layout(context, 'board', loading('Checking the mission forum')));
  try {
    const { check } = await api<{ check: BoardCheck }>('/api/console/board');
    if (!context.current()) return;
    const item = (ok: boolean, title: string, text: Child) => h('li', { class: ok ? 'check-item check-ok' : 'check-item check-bad' },
      h('span', { class: 'check-mark', 'aria-hidden': 'true' }, icon(ok ? 'check' : 'alert', 16)),
      h('div', null, h('strong', null, title), h('div', { class: 'muted small' }, text)));
    clear(root, layout(context, 'board', [
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Board setup'),
        h('p', { class: 'muted page-sub' }, 'Setup and repair run from Discord with /gmc-setup, which needs Manage Channels. This page checks the result.'))),
      h('ul', { class: 'panel checks' },
        item(check.configured, 'Mission forum bound', check.configured ? 'This server has a mission board.' : 'Run /gmc-setup in Discord.'),
        item(Boolean(check.forum), 'Forum reachable', check.forum ? h('a', { href: check.forum.url, target: '_blank', rel: 'noopener' }, `#${check.forum.name}`) : 'The bot cannot view the bound forum.'),
        item(Boolean(check.controlPost?.pinned), 'Control post pinned', check.controlPost ? h('a', { href: check.controlPost.url, target: '_blank', rel: 'noopener' }, check.controlPost.pinned ? 'Open the pinned post' : 'Post found but not pinned') : 'No control post found.'),
        item(Boolean(check.forum) && !check.missingTags.length, 'Category tags', check.missingTags.length ? `Missing: ${check.missingTags.join(', ')}` : 'All 11 categories and Mission Control are tagged.'),
        item(Boolean(check.forum) && !check.missingPermissions.length, 'Bot permissions in the forum', check.missingPermissions.length ? `Missing: ${check.missingPermissions.join(', ')}` : 'View Channel, Send Messages, Send Messages in Threads, Read Message History, Embed Links, Manage Channels, Manage Threads.'),
      ),
      check.problems.length ? h('section', { class: 'panel panel-error' }, h('h2', { class: 'panel-title' }, 'To fix'), h('ul', { class: 'plain-list' }, check.problems.map((problem) => h('li', null, problem)))) : h('div', { class: 'panel note' }, 'Everything checks out.'),
    ]));
  } catch (error) {
    clear(root, layout(context, 'board', errorPanel(error, () => { void boardPage(root, context); })));
  }
}

async function maintenancePage(root: HTMLElement, context: Context): Promise<void> {
  clear(root, layout(context, 'maintenance', loading('Loading backups')));
  const list = h('div');
  function paint(files: BackupFile[]): void {
    clear(list, files.length ? h('div', { class: 'table-wrap panel panel-flush' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, h('th', null, 'File'), h('th', null, 'Type'), h('th', null, 'Size'), h('th', null, 'Created'), h('th', null, h('span', { class: 'visually-hidden' }, 'Download')))),
      h('tbody', null, files.map((file) => h('tr', null,
        h('td', { class: 'mono' }, file.name), h('td', null, file.kind), h('td', null, bytes(file.size)), h('td', null, fullWhen(file.createdAt)),
        h('td', { class: 'align-end' }, h('a', { class: 'button button-secondary button-small', href: `/api/console/maintenance/files/${encodeURIComponent(file.name)}`, download: file.name }, icon('download', 14), 'Download')),
      ))),
    )) : empty('No backups or exports yet.'));
  }
  const run = (path: string) => (event: Event) => busy(event.currentTarget as HTMLButtonElement, async () => {
    const result = await api<{ files: BackupFile[]; notice: string }>(path, { method: 'POST' });
    toast(result.notice);
    paint(result.files);
  });
  try {
    const { files } = await api<{ files: BackupFile[] }>('/api/console/maintenance');
    if (!context.current()) return;
    paint(files);
    clear(root, layout(context, 'maintenance', [
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Maintenance'),
        h('p', { class: 'muted page-sub' }, 'Files are written to the backups folder beside the database. They contain member data: download them over a secure connection and store them privately.'))),
      h('div', { class: 'row' },
        h('button', { class: 'button button-primary', type: 'button', onClick: run('/api/console/maintenance/backup') }, 'Create SQLite backup'),
        h('button', { class: 'button button-secondary', type: 'button', onClick: run('/api/console/maintenance/export') }, 'Export for PostgreSQL'),
      ),
      list,
      h('div', { class: 'panel note' }, 'To restore, stop the bot, put the backup in place as gmc.sqlite in a fresh data folder, and start the bot again. Keep the restored database separate from -wal and -shm files from other copies.'),
    ]));
  } catch (error) {
    clear(root, layout(context, 'maintenance', errorPanel(error, () => { void maintenancePage(root, context); })));
  }
}

export async function renderConsole(root: HTMLElement, context: Context, parts: string[], params: URLSearchParams): Promise<void> {
  if (!context.viewer.moderator) {
    clear(root, h('div', { class: 'panel panel-notice' }, 'The staff console needs Manage Threads in the mission forum.'));
    return;
  }
  const [page, id] = parts;
  if (!page) return overview(root, context);
  if (page === 'missions') return missions(root, context, id ?? null, params);
  if (page === 'sync') return syncPage(root, context);
  if (page === 'notifications') return notificationsPage(root, context);
  if (page === 'board') return boardPage(root, context);
  if (page === 'maintenance' && context.viewer.operator) return maintenancePage(root, context);
  clear(root, layout(context, 'overview', empty('That console page does not exist.')));
}
