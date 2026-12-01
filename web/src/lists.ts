import { api, query } from './api.js';
import { clear, h, icon } from './dom.js';
import { ago, plural, zoneName } from './format.js';
import type { Context } from './main.js';
import type { MissionList, MissionSummary } from './types.js';
import { empty, errorPanel, loading, missionCard } from './ui.js';

type View = 'active' | 'mine' | 'history';

const titles: Record<View, string> = { active: 'Mission Board', mine: 'My Missions', history: 'Mission History' };
const intros: Record<View, string> = {
  active: 'Post a mission, find a crew, or respond to a request for assistance.',
  mine: 'Missions you lead and crews you joined, including ones you later left.',
  history: 'Completed and cancelled missions with their briefings and activity logs.',
};
const emptyText: Record<View, string> = {
  active: 'No active missions match this filter.',
  mine: 'Missions you lead and crews you are listed on will appear here.',
  history: 'Completed and cancelled missions will appear here.',
};

// Filters persist while the page stays open.
const filters = {
  category: { active: '', mine: '', history: '' } as Record<View, string>,
  status: 'all' as 'all' | 'open' | 'in_progress',
  openOnly: false,
};

export async function renderList(root: HTMLElement, context: Context, view: View): Promise<void> {
  const items: MissionSummary[] = [];
  let offset = 0;
  let hasMore = false;
  let requestId = 0;
  const grid = h('div', { class: 'card-grid' });
  const status = h('p', { class: 'muted page-sub' });
  const alertsSlot = h('div', { class: 'alerts' });
  const more = h('div', { class: 'more' });

  function paint(): void {
    clear(grid, items.length ? items.map((mission) => missionCard(mission, { relation: view === 'mine' })) : empty(emptyText[view]));
    status.textContent = `${plural(items.length, 'mission')}${hasMore ? ' so far' : ''} · times in your local time (${zoneName()})`;
    clear(more, hasMore ? h('button', { class: 'button button-secondary', type: 'button', onClick: (event: Event) => load(event.currentTarget as HTMLButtonElement) }, 'Load more missions') : null);
  }

  async function load(button?: HTMLButtonElement): Promise<void> {
    const id = ++requestId;
    const pageOffset = offset;
    const isCurrent = () => context.current() && id === requestId;
    if (button) button.disabled = true;
    try {
      const result = await api<MissionList>(`/api/missions${query({
        view,
        category: filters.category[view],
        status: view === 'active' && filters.status !== 'all' ? filters.status : undefined,
        hasSpace: view === 'active' && filters.openOnly ? 1 : undefined,
        offset: pageOffset,
      })}`);
      if (!isCurrent()) return;
      const loaded = new Set(items.map(({ id }) => id));
      items.push(...result.items.filter((mission) => !loaded.has(mission.id)));
      offset = result.offset + result.items.length;
      hasMore = result.hasMore;
      if (view === 'active' && pageOffset === 0) {
        clear(alertsSlot, result.alerts.map((alert) => h('section', { class: 'alert-banner', 'aria-label': 'Assistance request' },
          icon('alert', 22),
          h('div', { class: 'alert-text' },
            h('div', { class: 'alert-title' }, `Assistance requested · ${alert.mission.title}`),
            h('div', { class: 'alert-note' }, alert.note ? `“${alert.note}”` : '', alert.who ? ` — ${alert.who.name}, ${ago(alert.at)}` : ''),
          ),
          alert.mission.threadUrl
            ? h('a', { class: 'button button-alert', href: alert.mission.threadUrl, target: '_blank', rel: 'noopener' }, 'Open mission thread')
            : h('a', { class: 'button button-alert', href: `#/mission/${alert.mission.id}` }, 'View mission'),
        )));
      }
      paint();
    } catch (error) {
      if (!isCurrent()) return;
      const target = pageOffset ? more : grid;
      clear(target, errorPanel(error, () => { void load(); }));
    } finally {
      if (button?.isConnected) button.disabled = false;
    }
  }

  async function reload(): Promise<void> {
    items.length = 0;
    offset = 0;
    hasMore = false;
    status.textContent = '';
    clear(grid, loading('Loading missions'));
    clear(more);
    await load();
  }

  const categories = ['', ...context.categories];
  function selectButton(button: HTMLButtonElement, selected: boolean, activeClass: string): void {
    button.classList.toggle(activeClass, selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  const chipButtons = categories.map((category) => {
    const button = h('button', {
      class: 'chip-button', type: 'button',
      onClick: () => {
        if (filters.category[view] === category) return;
        filters.category[view] = category;
        for (const chip of chipButtons) selectButton(chip, chip === button, 'chip-on');
        void reload();
      },
    }, category || 'All categories');
    selectButton(button, filters.category[view] === category, 'chip-on');
    return button;
  });
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Mission category' }, chipButtons);

  const openOnly = h('input', { type: 'checkbox', checked: filters.openOnly });
  const statuses = [['all', 'All'], ['open', 'Recruiting'], ['in_progress', 'In progress']] as const;
  const statusButtons = statuses.map(([value, label]) => h('button', {
    type: 'button', class: 'segment',
    onClick: () => {
      if (filters.status === value) return;
      filters.status = value;
      if (value !== 'open') filters.openOnly = false;
      updateStatusControls();
      void reload();
    },
  }, label));
  function updateStatusControls(): void {
    openOnly.checked = filters.openOnly;
    statusButtons.forEach((button, index) => selectButton(button, statuses[index]?.[0] === filters.status, 'segment-on'));
  }
  openOnly.addEventListener('change', () => {
    filters.openOnly = openOnly.checked;
    if (filters.openOnly) filters.status = 'open';
    updateStatusControls();
    void reload();
  });
  updateStatusControls();

  const controls = view === 'active' ? h('div', { class: 'toolbar' },
    h('div', { class: 'segmented', role: 'group', 'aria-label': 'Status' }, statusButtons),
    h('label', { class: 'check' }, openOnly, 'Open seats only'),
  ) : null;

  clear(root,
    !context.boardConfigured ? h('div', { class: 'panel panel-notice' }, 'The mission board is not set up yet. Ask a moderator to run /gmc-setup in Discord.') : null,
    h('div', { class: 'page-head' },
      h('div', null, h('h1', null, titles[view]), status),
      controls,
    ),
    h('p', { class: 'page-intro' }, intros[view]),
    alertsSlot,
    view !== 'mine' ? chips : null,
    grid,
    more,
  );
  await reload();
}
