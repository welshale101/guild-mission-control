import { api } from './api.js';
import { clear, h, icon } from './dom.js';
import { localStart, when, zoneName } from './format.js';
import type { Context } from './main.js';
import type { Saved, SeatGroup } from './types.js';
import { busy, counter, field, seatRows, toast } from './ui.js';

interface Role { name: string; count: number }

function normalized(name: string): string {
  return name.trim().normalize('NFKC').toLowerCase();
}

export function renderPost(root: HTMLElement, context: Context): void {
  const state = { category: context.categories[0] ?? '', capacity: 4, roles: [] as Role[] };
  // Field errors wait for the first submit; seat errors show while the crew is being built.
  let attempted = false;

  const title = h('input', { type: 'text', maxlength: 90, required: true, autocomplete: 'off' });
  const brief = h('textarea', { rows: 5, maxlength: 1000, required: true, placeholder: 'Objective, equipment and anything the crew should bring.' });
  const date = h('input', { type: 'date' });
  const time = h('input', { type: 'time' });
  const rally = h('input', { type: 'text', maxlength: 150, autocomplete: 'off', placeholder: 'Voice channel, region or meeting point' });
  const errorBox = h('div', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'button button-primary button-large', type: 'submit', disabled: !context.boardConfigured }, 'Publish to forum');

  const categoryGrid = h('div', { class: 'tile-grid' }, context.categories.map((category) => h('label', { class: 'tile-choice' },
    h('input', {
      type: 'radio', class: 'visually-hidden', name: 'mission-category', value: category, checked: category === state.category,
      onChange: () => { state.category = category; paintPreview(); },
    }),
    h('span', { class: 'tile' }, category),
  )));
  const capacityOut = h('output', { class: 'stepper-value', 'aria-live': 'polite' });
  const rolesList = h('div', { class: 'roles' });
  const addRoleLabel = h('span', null, 'Add role');
  const addRole = h('button', { class: 'button button-dashed', type: 'button' }, icon('plus', 16), addRoleLabel);
  const summary = h('div', { class: 'summary-bar' });
  const preview = h('article', { class: 'card mission-card preview' });

  function validate(all = true): string {
    const reserved = state.roles.reduce((sum, role) => sum + role.count, 0);
    const names = state.roles.map((role) => normalized(role.name));
    if (all && !state.category) return 'Choose a mission category.';
    if (all && title.value.trim().length < 3) return 'Mission title must use 3–90 characters.';
    if (all && !brief.value.trim()) return 'Mission description must use 1–1000 characters.';
    if (all && Boolean(date.value) !== Boolean(time.value)) return 'Enter both a start date and time, or leave both blank for an unscheduled mission.';
    if (all && (date.validity.badInput || time.validity.badInput || localStart(date.value, time.value) === undefined)) {
      return 'Choose a valid date and time in your time zone.';
    }
    if (all && names.some((name) => !name)) return 'Crew role name must use 1–40 characters.';
    if (new Set(names).size !== names.length) return 'Use a different name for each crew role.';
    if (state.roles.some((role) => role.count > state.capacity)) return 'Each crew role needs at least one seat within the crew capacity.';
    if (reserved > state.capacity) return 'Reserved seats exceed the crew capacity.';
    return '';
  }

  function seats(): SeatGroup[] {
    const reserved = state.roles.reduce((sum, role) => sum + role.count, 0);
    const groups: SeatGroup[] = state.roles.filter((role) => role.name.trim()).map((role) => ({ role: role.name, label: role.name.trim(), count: role.count, taken: 0 }));
    if (state.capacity - reserved > 0) groups.push({ role: null, label: 'General', count: state.capacity - reserved, taken: 0 });
    return groups;
  }

  function paintPreview(): void {
    const iso = localStart(date.value, time.value);
    clear(preview,
      h('div', { class: 'card-top' }, h('span', { class: 'category' }, state.category), h('span', { class: 'badge badge-open' }, 'Recruiting')),
      h('div', { class: 'card-body' },
        h('h2', { class: 'card-title' }, title.value.trim() || 'Mission title'),
        h('div', { class: 'meta' }, h('span', { class: 'meta-item' }, icon('clock', 14), iso === undefined ? 'Check start time' : when(iso)),
          h('span', { class: 'meta-item' }, icon('pin', 14), rally.value.trim() || 'Rally point set in the thread')),
        h('div', { class: 'lead-line' }, 'Mission lead ', h('strong', null, context.viewer.name)),
      ),
      seatRows(seats()),
      h('div', { class: 'card-foot' }, h('span', { class: 'muted' }, `0 of ${state.capacity} crew seats filled`)),
    );
    const reserved = state.roles.reduce((sum, role) => sum + role.count, 0);
    clear(summary,
      h('span', null, 'Reserved ', h('strong', null, String(reserved)), ` of ${state.capacity}`),
      h('span', null, 'General seats ', h('strong', null, String(Math.max(0, state.capacity - reserved)))),
    );
    const problem = validate(attempted);
    errorBox.textContent = problem;
    errorBox.hidden = !problem;
  }

  function stepper(labels: [string, string], value: () => number, change: (delta: number) => void, out: HTMLElement): HTMLElement {
    out.textContent = String(value());
    return h('div', { class: 'stepper' },
      h('button', { class: 'stepper-button', type: 'button', 'aria-label': labels[0], onClick: () => change(-1) }, icon('minus', 18)),
      out,
      h('button', { class: 'stepper-button', type: 'button', 'aria-label': labels[1], onClick: () => change(1) }, icon('plus', 18)),
    );
  }

  function paintRoles(): void {
    capacityOut.textContent = String(state.capacity);
    clear(rolesList, state.roles.map((role, index) => {
      const name = h('input', {
        type: 'text', maxlength: 40, value: role.name, 'aria-label': `Role ${index + 1} name`, placeholder: 'Role name, such as Coordinator',
        onInput: (event: Event) => { role.name = (event.target as HTMLInputElement).value; paintPreview(); },
      });
      const out = h('output', { class: 'stepper-value small', 'aria-live': 'polite' });
      return h('div', { class: 'role-row' },
        name,
        stepper([`Fewer seats for role ${index + 1}`, `More seats for role ${index + 1}`], () => role.count, (delta) => {
          role.count = Math.min(25, Math.max(1, role.count + delta));
          out.textContent = String(role.count);
          paintPreview();
        }, out),
        h('button', { class: 'icon-button', type: 'button', 'aria-label': `Remove role ${index + 1}`, onClick: () => { state.roles.splice(index, 1); paintRoles(); } }, icon('close', 18)),
      );
    }));
    addRole.disabled = state.roles.length >= 10;
    addRoleLabel.textContent = `Add role (${state.roles.length} of 10)`;
    paintPreview();
  }

  addRole.addEventListener('click', () => {
    if (state.roles.length >= 10) return;
    state.roles.push({ name: '', count: 1 });
    paintRoles();
    const inputs = rolesList.querySelectorAll('input');
    inputs[inputs.length - 1]?.focus();
  });
  for (const control of [title, brief, date, time, rally]) control.addEventListener('input', paintPreview);

  const form = h('form', { class: 'post-form', novalidate: true },
    h('fieldset', { class: 'panel' },
      h('legend', { class: 'panel-title' }, 'Category'),
      categoryGrid,
    ),
    h('fieldset', { class: 'panel stack-lg' },
      h('legend', { class: 'panel-title' }, 'Briefing'),
      field('Mission title', title, { counter: counter(title, 90) }),
      field('Mission briefing', brief, { counter: counter(brief, 1000) }),
      h('div', { class: 'field-row' },
        field('Start date', date, { optional: true }),
        field('Start time', time, { optional: true }),
        field('Rally point', rally, { optional: true, counter: counter(rally, 150) }),
      ),
      h('p', { class: 'hint' }, `Enter the time in your time zone (${zoneName()}). Each member sees it in their own local time. Leave both fields blank for an unscheduled mission.`),
    ),
    h('fieldset', { class: 'panel stack-lg' },
      h('legend', { class: 'panel-title' }, 'Crew'),
      h('div', { class: 'split' },
        h('div', null, h('div', { class: 'label' }, 'Crew seats'), h('p', { class: 'hint' }, '1–25 seats. As mission lead you hold your own place outside these.')),
        stepper(['Fewer crew seats', 'More crew seats'], () => state.capacity, (delta) => { state.capacity = Math.min(25, Math.max(1, state.capacity + delta)); capacityOut.textContent = String(state.capacity); paintPreview(); }, capacityOut),
      ),
      h('div', null, h('div', { class: 'label' }, 'Reserved roles', h('span', { class: 'optional' }, ' (optional)')),
        h('p', { class: 'hint' }, 'Reserve seats for specific jobs. Seats you do not reserve are open to anyone.')),
      rolesList,
      addRole,
      summary,
    ),
    errorBox,
    h('div', { class: 'form-actions' }, submit, h('a', { class: 'button button-quiet', href: '#/' }, 'Cancel')),
  );

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!context.boardConfigured) return;
    attempted = true;
    const problem = validate();
    if (problem) {
      errorBox.textContent = problem;
      errorBox.hidden = false;
      errorBox.scrollIntoView({ block: 'center' });
      return;
    }
    void busy(submit, async () => {
      const result = await api<Saved>('/api/missions', {
        method: 'POST',
        body: {
          category: state.category,
          title: title.value,
          description: brief.value,
          startsAt: localStart(date.value, time.value),
          rally: rally.value,
          capacity: state.capacity,
          slots: state.roles.map((role) => ({ name: role.name, count: role.count })),
        },
      });
      if (!result) return;
      toast(result.notice);
      if (context.current()) context.navigate(`#/mission/${result.mission.id}`);
    });
  });

  clear(root,
    h('a', { class: 'back', href: '#/' }, icon('back', 16), 'Mission Board'),
    h('div', { class: 'page-head' }, h('h1', null, 'Post a mission')),
    !context.boardConfigured ? h('div', { class: 'panel panel-notice' }, 'The mission board is not set up yet. Ask a moderator to run /gmc-setup in Discord before posting.') : null,
    h('div', { class: 'columns' },
      h('div', { class: 'column-main' }, form),
      h('aside', { class: 'column-side' },
        h('div', { class: 'eyebrow' }, 'Live preview'),
        preview,
        h('div', { class: 'panel small-print' },
          h('p', null, h('strong', null, 'Forum post'), ' · A thread in the mission forum, tagged with the category. The mission ID is added to its name.'),
          h('p', null, h('strong', null, 'Notifications'), ' · Members who opted in to new missions get a direct message.'),
        ),
      ),
    ),
  );
  paintRoles();
}
