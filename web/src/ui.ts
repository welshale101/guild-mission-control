import { ApiError } from './api.js';
import { h, icon, type Child } from './dom.js';
import { when } from './format.js';
import type { MissionSummary, Person, SeatGroup, Status } from './types.js';

export function statusBadge(status: Status, label: string): HTMLElement {
  return h('span', { class: `badge badge-${status.replace('_', '-')}` }, label);
}

export function avatar(person: Person, size: 'small' | 'medium' = 'small'): HTMLElement {
  if (person.avatarUrl) {
    return h('img', { class: `avatar avatar-${size}`, src: person.avatarUrl, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  }
  return h('span', { class: `avatar avatar-${size} avatar-initial`, 'aria-hidden': 'true' }, person.name.slice(0, 1).toUpperCase());
}

export function pips(group: SeatGroup): HTMLElement {
  const row = h('span', { class: 'pips', role: 'img', 'aria-label': `${group.label}: ${group.taken} of ${group.count} seats filled` });
  const shown = Math.min(group.count, 25);
  for (let index = 0; index < shown; index += 1) row.append(h('span', { class: index < group.taken ? 'pip pip-filled' : 'pip' }));
  return row;
}

export function seatRows(seats: SeatGroup[]): HTMLElement {
  return h('div', { class: 'seat-rows' }, seats.map((group) => h('div', { class: 'seat-row' },
    h('span', { class: 'seat-label' }, group.label),
    pips(group),
    h('span', { class: 'seat-count' }, `${group.taken}/${group.count}`),
  )));
}

export function meta(iconName: string, text: Child): HTMLElement {
  return h('span', { class: 'meta-item' }, icon(iconName, 14), text);
}

const relationLabels = { lead: 'Mission lead', crew: 'On crew', former: 'Left crew' } as const;

export function missionCard(mission: MissionSummary, options: { relation?: boolean } = {}): HTMLElement {
  const href = `#/mission/${mission.id}`;
  const recruiting = mission.status === 'open';
  const full = mission.filled >= mission.capacity;
  let action: HTMLElement;
  if (recruiting && !full && mission.relation !== 'lead' && mission.relation !== 'crew') action = h('a', { class: 'button button-primary', href }, 'Join Crew');
  else if (recruiting && full && mission.relation !== 'lead' && mission.relation !== 'crew') action = h('span', { class: 'button button-disabled', 'aria-disabled': 'true' }, 'Crew full');
  else action = h('a', { class: 'button button-secondary', href }, 'View mission');
  return h('article', { class: 'card mission-card' },
    h('div', { class: 'card-top' },
      h('span', { class: 'category' }, mission.category),
      h('span', { class: 'badges' },
        options.relation && mission.relation ? h('span', { class: `badge badge-relation` }, relationLabels[mission.relation]) : null,
        statusBadge(mission.status, mission.statusLabel)),
    ),
    h('div', { class: 'card-body' },
      h('h2', { class: 'card-title' }, h('a', { href }, mission.title)),
      h('div', { class: 'meta' }, meta('clock', when(mission.startsAt)), meta('pin', mission.rally || 'Rally point set in the thread')),
      h('div', { class: 'lead-line' }, 'Mission lead ', h('strong', null, mission.lead.name)),
    ),
    mission.assistance ? h('div', { class: 'chip chip-alert' },
      recruiting || mission.status === 'in_progress' ? 'Assistance requested' : 'Last assistance request') : null,
    !mission.published && (mission.status === 'open' || mission.status === 'in_progress')
      ? h('div', { class: 'chip chip-muted' }, 'Publishing to the forum') : null,
    seatRows(mission.seats),
    h('div', { class: 'card-foot' },
      h('span', { class: 'muted' }, `${mission.filled} of ${mission.capacity} crew seats filled`),
      action,
    ),
  );
}

export function loading(label = 'Loading'): HTMLElement {
  return h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), `${label}…`);
}

export function errorPanel(error: unknown, retry?: () => void): HTMLElement {
  const message = error instanceof ApiError ? error.message : 'Something went wrong. Try again.';
  return h('div', { class: 'panel panel-error', role: 'alert' },
    h('p', null, message),
    retry ? h('button', { class: 'button button-secondary', type: 'button', onClick: retry }, 'Try again') : null,
  );
}

export function empty(text: string, action?: HTMLElement): HTMLElement {
  return h('div', { class: 'empty' }, h('p', null, text), action ?? null);
}

let toastRegion: HTMLElement | null = null;

export function toast(message: string, kind: 'info' | 'error' = 'info'): void {
  if (!toastRegion) {
    toastRegion = h('div', { class: 'toasts', 'aria-live': 'polite' });
    document.body.append(toastRegion);
  }
  const item = h('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  toastRegion.append(item);
  setTimeout(() => item.remove(), kind === 'error' ? 8000 : 5000);
}

/** Run an action from a button, disabling it while it runs and reporting failures. */
export async function busy<T>(button: HTMLButtonElement | null, task: () => Promise<T>): Promise<T | undefined> {
  if (button?.disabled) return undefined;
  if (button) button.disabled = true;
  try {
    return await task();
  } catch (error) {
    toast(error instanceof ApiError ? error.message : 'Something went wrong. Try again.', 'error');
    return undefined;
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

export interface DialogOptions {
  title: string;
  body?: Child;
  confirm: string;
  danger?: boolean;
}

/** A modal dialog. Resolves with the form data on confirm, or null on cancel. */
export function dialog(options: DialogOptions, fields: Child = null): Promise<FormData | null> {
  return new Promise((resolve) => {
    const form = h('form', { method: 'dialog', class: 'dialog-form' },
      h('h2', { class: 'dialog-title' }, options.title),
      options.body ? h('div', { class: 'dialog-body' }, options.body) : null,
      fields,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'button button-secondary', type: 'submit', value: 'cancel', formnovalidate: true }, 'Cancel'),
        h('button', { class: `button ${options.danger ? 'button-danger' : 'button-primary'}`, type: 'submit', value: 'confirm' }, options.confirm),
      ),
    );
    const element = h('dialog', { class: 'dialog', 'aria-label': options.title }, form);
    let result: FormData | null = null;
    const onNavigate = () => { if (element.open) element.close(); };
    form.addEventListener('submit', (event) => {
      const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
      if (submitter?.value === 'confirm') result = new FormData(form);
    });
    element.addEventListener('close', () => {
      window.removeEventListener('hashchange', onNavigate);
      element.remove();
      resolve(result);
    });
    document.body.append(element);
    element.showModal();
    window.addEventListener('hashchange', onNavigate);
  });
}

export function sectionTitle(text: string, extra?: Child): HTMLElement {
  return h('div', { class: 'section-title' }, h('h2', null, text), extra ?? null);
}

export function field(label: string, control: HTMLElement, options: { hint?: string; counter?: HTMLElement; optional?: boolean } = {}): HTMLElement {
  const id = control.id || `field-${Math.random().toString(36).slice(2, 9)}`;
  control.id = id;
  return h('div', { class: 'field' },
    h('div', { class: 'field-head' },
      h('label', { for: id }, label, options.optional ? h('span', { class: 'optional' }, ' (optional)') : null),
      options.counter ?? null,
    ),
    control,
    options.hint ? h('p', { class: 'hint' }, options.hint) : null,
  );
}

/** Live character counter for a text input. */
export function counter(control: HTMLInputElement | HTMLTextAreaElement, max: number): HTMLElement {
  const output = h('span', { class: 'counter' }, `${control.value.length}/${max}`);
  control.addEventListener('input', () => { output.textContent = `${control.value.length}/${max}`; });
  return output;
}
