import { api, query } from './api.js';
import { clear, h, icon } from './dom.js';
import { fullWhen, stamp } from './format.js';
import type { Context } from './main.js';
import type { EventView, MissionDetail, Saved, SeatOption } from './types.js';
import { avatar, busy, dialog, errorPanel, loading, statusBadge, toast } from './ui.js';

export function eventItem(event: EventView): HTMLElement {
  return h('li', { class: 'event' },
    h('time', { class: 'event-time', datetime: event.at }, stamp(event.at)),
    h('span', { class: 'event-text' }, h('strong', null, event.who.name), ` ${event.label.toLowerCase()}`, event.detail && event.kind !== 'created' ? h('span', { class: 'muted' }, ` · ${event.detail}`) : null),
  );
}

/** Activity log with "Load older" paging. */
export function activityLog(missionId: string, first?: { events: EventView[]; more: boolean }): HTMLElement {
  const list = h('ol', { class: 'events' });
  const footer = h('div');
  let offset = 0;
  function add(events: EventView[], more: boolean): void {
    list.append(...events.map(eventItem));
    offset += events.length;
    clear(footer, more ? h('button', {
      class: 'button button-quiet', type: 'button',
      onClick: (event: Event) => busy(event.currentTarget as HTMLButtonElement, async () => {
        const page = await api<{ events: EventView[]; hasMore: boolean }>(`/api/missions/${missionId}/activity${query({ offset })}`);
        add(page.events, page.hasMore);
      }),
    }, 'Load older activity') : null);
  }
  function loadInitial(): void {
    clear(footer, loading('Loading activity'));
    void api<{ events: EventView[]; hasMore: boolean }>(`/api/missions/${missionId}/activity`)
      .then((page) => add(page.events, page.hasMore))
      .catch((error: unknown) => clear(footer, errorPanel(error, loadInitial)));
  }
  if (first) add(first.events, first.more);
  else loadInitial();
  return h('section', { class: 'panel', 'aria-label': 'Activity log' }, h('h2', { class: 'panel-title' }, 'Activity log'), list, footer);
}

function seatName(option: SeatOption): string {
  return option.role ? `${option.role} seat` : 'general seat';
}

/** Seat map: one group per role; open seats are buttons when the viewer can take them. */
function seatMap(mission: MissionDetail, viewerId: string, onTake: (option: SeatOption) => void): HTMLElement {
  const groups = mission.viewer.seatOptions.map((option) => {
    const occupants = mission.crew.filter((member) => member.role === option.role);
    const seats: HTMLElement[] = occupants.map((member) => h('div', { class: member.id === viewerId ? 'seat seat-mine' : 'seat seat-taken' },
      avatar(member), h('span', { class: 'seat-name' }, member.name)));
    const open = Math.max(0, option.count - occupants.length);
    for (let index = 0; index < open; index += 1) {
      seats.push(mission.viewer.canJoin
        ? h('button', { class: 'seat seat-open', type: 'button', 'data-mission-action': true, onClick: () => onTake(option), 'aria-label': `Take a ${seatName(option)}` },
          h('span', { class: 'seat-plus' }, icon('plus', 16)), h('span', { class: 'seat-name' }, 'Open seat'))
        : h('div', { class: 'seat seat-empty' }, h('span', { class: 'seat-name' }, 'Open seat')));
    }
    return h('div', { class: 'seat-group' },
      h('div', { class: 'seat-group-head' }, h('span', null, option.label), h('span', { class: 'muted' }, `${option.taken}/${option.count}`)),
      h('div', { class: 'seat-grid' }, seats),
    );
  });
  return h('div', { class: 'seat-map' },
    h('div', { class: 'seat-group' },
      h('div', { class: 'seat-group-head' }, h('span', null, 'Mission lead')),
      h('div', { class: 'seat-grid' }, h('div', { class: 'seat seat-lead' }, avatar(mission.lead), h('span', { class: 'seat-name' }, mission.lead.name))),
    ),
    groups,
  );
}

export async function renderMission(root: HTMLElement, context: Context, id: string): Promise<void> {
  clear(root, loading('Loading mission'));
  let mission: MissionDetail;
  try {
    mission = (await api<{ mission: MissionDetail }>(`/api/missions/${encodeURIComponent(id)}`)).mission;
  } catch (error) {
    if (context.current()) clear(root, h('a', { class: 'back', href: context.backHref }, icon('back', 16), context.backLabel),
      errorPanel(error, () => { void renderMission(root, context, id); }));
    return;
  }
  if (!context.current()) return;

  function apply(result: Saved): void {
    toast(result.notice);
    if (!context.current()) return;
    mission = result.mission;
    paint();
    root.focus({ preventScroll: true });
  }

  let acting = false;
  function runAction(task: () => Promise<void>): void {
    if (acting || !context.current()) return;
    acting = true;
    const focus = document.activeElement;
    const buttons = root.querySelectorAll<HTMLButtonElement>('button[data-mission-action]');
    for (const button of buttons) button.disabled = true;
    void busy(null, task).finally(() => {
      acting = false;
      for (const button of buttons) button.disabled = false;
      if (focus instanceof HTMLButtonElement && root.contains(focus)) focus.focus({ preventScroll: true });
    });
  }

  const take = (option: SeatOption) => runAction(async () => {
    const verb = mission.viewer.isCrew ? 'Move to' : 'Take';
    const title = `${verb} a ${seatName(option)}?`;
    const confirmed = await dialog({ title, body: mission.title, confirm: mission.viewer.isCrew ? 'Change seat' : 'Join Crew' });
    if (!confirmed) return;
    apply(await api<Saved>(`/api/missions/${mission.id}/join`, { method: 'POST', body: { role: option.role } }));
  });

  const leave = () => runAction(async () => {
    const confirmed = await dialog({ title: 'Leave this crew?', body: 'Your seat opens for someone else. You can rejoin while the mission is recruiting.', confirm: 'Leave Crew', danger: true });
    if (confirmed) apply(await api<Saved>(`/api/missions/${mission.id}/leave`, { method: 'POST' }));
  });

  const assist = () => runAction(async () => {
    const note = h('textarea', { name: 'note', rows: 4, maxlength: 500, required: true, placeholder: 'Where are you, and what help do you need?' });
    const data = await dialog({
      title: 'Request assistance',
      body: 'Members who opted in to assistance requests get a direct message with a link to the mission thread.',
      confirm: 'Send request',
    }, h('div', { class: 'field' }, h('label', { for: 'assist-note' }, 'What help do you need?'), Object.assign(note, { id: 'assist-note' })));
    const text = String(data?.get('note') ?? '').trim();
    if (text) apply(await api<Saved>(`/api/missions/${mission.id}/assistance`, { method: 'POST', body: { note: text } }));
  });

  const setStatus = (status: string, label: string) => () => runAction(async () => {
    const closing = status !== 'in_progress';
    const confirmed = await dialog({
      title: `${label}?`,
      body: closing ? 'The crew roster closes and the mission moves to Mission History. This cannot be undone.' : 'Recruiting stops. Current crew members can still release their seats.',
      confirm: label,
      danger: status === 'cancelled',
    });
    if (confirmed) apply(await api<Saved>(`/api/missions/${mission.id}/status`, { method: 'POST', body: { status } }));
  });

  function paint(): void {
    const viewer = mission.viewer;
    const active = mission.status === 'open' || mission.status === 'in_progress';
    const yourSeat = viewer.isLead ? 'You lead this mission.'
      : viewer.isCrew ? `You hold a ${viewer.seat ?? 'general'} seat.`
        : viewer.canJoin ? 'Choose an open seat on the seat map to join the crew.'
          : mission.status === 'open' ? 'All crew seats are currently filled.' : 'This crew is no longer recruiting.';
    clear(root,
      h('a', { class: 'back', href: context.backHref }, icon('back', 16), context.backLabel),
      h('header', { class: 'mission-head' },
        h('div', { class: 'card-top' }, h('span', { class: 'category' }, mission.category), statusBadge(mission.status, mission.statusLabel)),
        h('h1', null, mission.title),
        h('div', { class: 'mission-sub' },
          h('span', { class: 'mono muted' }, `Mission ${mission.id}`),
          mission.threadUrl
            ? h('a', { class: 'link-external', href: mission.threadUrl, target: '_blank', rel: 'noopener' }, 'Open forum post', icon('external', 14))
            : active ? h('span', { class: 'muted' }, 'Publishing to the forum…') : h('span', { class: 'muted' }, 'Forum post unavailable'),
        ),
      ),
      mission.assistance ? h('section', { class: 'alert-banner', 'aria-label': 'Assistance request' },
        icon('alert', 22),
        h('div', { class: 'alert-text' },
          h('div', { class: 'alert-title' }, active ? 'Assistance requested' : 'Last assistance request'),
          h('div', { class: 'alert-note' }, mission.assistance)),
      ) : null,
      h('div', { class: 'columns' },
        h('div', { class: 'column-main' },
          h('section', { class: 'panel', 'aria-label': 'Briefing' },
            h('h2', { class: 'panel-title' }, 'Briefing'),
            h('p', { class: 'briefing' }, mission.description),
            h('dl', { class: 'facts' },
              h('div', null, h('dt', null, 'Start time'), h('dd', null, fullWhen(mission.startsAt))),
              h('div', null, h('dt', null, 'Rally point'), h('dd', null, mission.rally || 'Set in the thread')),
              h('div', null, h('dt', null, 'Mission lead'), h('dd', null, mission.lead.name)),
              h('div', null, h('dt', null, 'Crew'), h('dd', null, `${mission.filled} of ${mission.capacity} seats filled`)),
            ),
          ),
          h('section', { class: 'panel', 'aria-label': 'Crew seats' },
            h('h2', { class: 'panel-title' }, 'Crew seats'),
            seatMap(mission, context.viewer.id, take),
          ),
        ),
        h('aside', { class: 'column-side' },
          h('section', { class: 'panel panel-trim', 'aria-label': 'Your seat' },
            h('h2', { class: 'panel-title' }, 'Your seat'),
            h('p', null, yourSeat),
            h('div', { class: 'stack' },
              viewer.canLeave ? h('button', { class: 'button button-secondary', type: 'button', 'data-mission-action': true, onClick: leave }, 'Leave Crew') : null,
              viewer.canAssist ? h('button', { class: 'button button-alert', type: 'button', 'data-mission-action': true, onClick: assist }, icon('alert', 16), 'Request Assistance') : null,
              mission.threadUrl ? h('a', { class: 'button button-quiet', href: mission.threadUrl, target: '_blank', rel: 'noopener' }, 'Coordinate in the thread') : null,
            ),
          ),
          viewer.canManage ? h('section', { class: 'panel', 'aria-label': 'Manage mission' },
            h('h2', { class: 'panel-title' }, 'Manage mission'),
            h('p', { class: 'muted' }, viewer.isLead ? 'As mission lead you can start, complete or cancel it.' : 'You can manage this mission as a moderator.'),
            h('div', { class: 'stack' }, viewer.nextStatuses.map((option) => h('button', {
              class: option.status === 'cancelled' ? 'button button-danger-outline' : option.status === 'completed' ? 'button button-primary' : 'button button-secondary',
              type: 'button', 'data-mission-action': true, onClick: setStatus(option.status, option.label),
            }, option.label))),
          ) : null,
          activityLog(mission.id),
        ),
      ),
    );
  }
  paint();
}
