import { api } from './api.js';
import { clear, emblem, h } from './dom.js';
import type { Context } from './main.js';
import type { Preferences, Profile } from './types.js';
import { busy, counter, errorPanel, field, loading, toast } from './ui.js';

export async function renderProfile(root: HTMLElement, context: Context): Promise<void> {
  clear(root, loading('Loading profile'));
  let profile: Profile | null;
  try {
    profile = (await api<{ profile: Profile | null }>('/api/me/profile')).profile;
  } catch (error) {
    clear(root, errorPanel(error, () => { void renderProfile(root, context); }));
    return;
  }
  if (!context.current()) return;
  const handle = h('input', { type: 'text', maxlength: 50, required: true, value: profile?.handle ?? '', autocomplete: 'off' });
  const equipment = h('textarea', { rows: 3, maxlength: 250, placeholder: 'Equipment or resources you can bring to a mission' }, profile?.ships ?? '');
  const roles = h('textarea', { rows: 3, maxlength: 250, placeholder: 'Roles you like to fill, such as Coordinator or Support' }, profile?.roles ?? '');
  const save = h('button', { class: 'button button-primary', type: 'submit' }, profile ? 'Save profile' : 'Create profile');
  const form = h('form', { class: 'panel stack-lg narrow' },
    field('Guild handle', handle, { counter: counter(handle, 50) }),
    field('Equipment', equipment, { optional: true, counter: counter(equipment, 250) }),
    field('Preferred roles', roles, { optional: true, counter: counter(roles, 250) }),
    h('div', { class: 'form-actions' }, save),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!handle.value.trim()) {
      toast('Enter your guild handle.', 'error');
      handle.focus();
      return;
    }
    void busy(save, async () => {
      const result = await api<{ profile: Profile; notice: string }>('/api/me/profile', {
        method: 'PUT', body: { handle: handle.value, ships: equipment.value, roles: roles.value },
      });
      toast(result.notice);
      save.textContent = 'Save profile';
    });
  });
  clear(root,
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Player Profile'),
      h('p', { class: 'muted page-sub' }, 'Privately record your guild handle, equipment and preferred crew roles.'))),
    form,
  );
}

const preferenceText: { key: keyof Preferences; title: string; text: string }[] = [
  { key: 'newMissions', title: 'New missions', text: 'A direct message when someone posts a mission.' },
  { key: 'missionUpdates', title: 'Updates on your missions', text: 'Status changes on missions you lead or crew.' },
  { key: 'assistance', title: 'Requests for assistance', text: 'A direct message when a crew asks for help with a mission.' },
];

export async function renderPreferences(root: HTMLElement, context: Context): Promise<void> {
  clear(root, loading('Loading notification preferences'));
  let preferences: Preferences;
  try {
    preferences = (await api<{ preferences: Preferences }>('/api/me/preferences')).preferences;
  } catch (error) {
    clear(root, errorPanel(error, () => { void renderPreferences(root, context); }));
    return;
  }
  if (!context.current()) return;
  const rows = preferenceText.map((item) => {
    const input = h('input', { type: 'checkbox', role: 'switch', class: 'switch', checked: preferences[item.key], id: `pref-${item.key}` });
    input.addEventListener('change', async () => {
      for (const entry of rows) entry.input.disabled = true;
      try {
        const result = await api<{ preferences: Preferences; notice: string }>('/api/me/preferences', {
          method: 'PUT', body: { [item.key]: input.checked },
        });
        preferences = result.preferences;
        toast(`${item.title} ${preferences[item.key] ? 'enabled' : 'disabled'}.`);
      } catch (error) {
        toast(error instanceof Error ? error.message : 'Could not save that setting.', 'error');
      } finally {
        for (const entry of rows) {
          entry.input.checked = preferences[entry.key];
          entry.input.disabled = false;
        }
      }
    });
    const row = h('div', { class: 'toggle-row' },
      h('label', { for: input.id, class: 'toggle-text' }, h('span', { class: 'toggle-title' }, item.title), h('span', { class: 'muted' }, item.text)),
      input,
    );
    return { key: item.key, input, row };
  });
  clear(root,
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Notification Preferences'),
      h('p', { class: 'muted page-sub' }, 'Choose which updates Guild Mission Control sends you by Discord direct message. Board actions still work if your DMs are closed.'))),
    h('div', { class: 'panel narrow toggles' }, rows.map(({ row }) => row)),
  );
}

export function renderHelp(root: HTMLElement): void {
  const topics: [string, string][] = [
    ['Post and recruit', 'Choose Post Mission, pick a category, write the briefing and set the crew seats. Reserve seats for roles such as Coordinator or Support. General seats are open to anyone. The bot publishes a forum thread for the mission. Discuss logistics in that thread.'],
    ['Find and join a mission', 'Browse the Mission Board, filter by category or status, and open a mission. Choose an open seat on the seat map to join the crew. Choose another open seat to switch roles, or Leave Crew if your plans change.'],
    ['Coordinate and close', 'Crew members and the mission lead can request assistance; members who opted in receive a direct message. The mission lead or a moderator can start, complete or cancel the mission. Closed missions stay in Mission History with their activity log.'],
    ['Manage your account', 'My Missions lists missions you lead or joined. Privately record your guild handle, equipment and roles in Player Profile. Turn direct messages on or off in Notification Preferences.'],
    ['Discord and this site', 'This site and the pinned post in the Discord forum use the same missions. A change in one appears in the other. If a forum update is delayed, the bot retries it automatically.'],
  ];
  clear(root,
    h('div', { class: 'page-head' }, h('h1', null, 'Help and Instructions')),
    h('div', { class: 'help-grid' }, topics.map(([title, text]) => h('section', { class: 'panel' }, h('h2', { class: 'panel-title' }, title), h('p', null, text)))),
  );
}

const signInErrors: Record<string, string> = {
  denied: 'Discord sign-in was cancelled.',
  state: 'The sign-in link expired. Try again.',
  discord: 'Discord could not confirm your account. Try again.',
  member: 'Your Discord account is not a member of this server.',
  access: 'Your Discord account cannot view the mission forum. Ask a moderator for access.',
  offline: 'The bot is not connected to Discord yet. Try again in a minute.',
};

export function signOut(event: Event): void {
  void busy(event.currentTarget as HTMLButtonElement, async () => {
    await api('/auth/logout', { method: 'POST' });
    location.assign('/');
  });
}

export function renderSignIn(root: HTMLElement, code: string | null, signedInWithoutAccess = false): void {
  const message = signedInWithoutAccess ? signInErrors.access : code ? signInErrors[code] ?? 'Sign-in failed. Try again.' : null;
  clear(root, h('div', { class: 'signin' },
    h('div', { class: 'signin-card panel panel-trim' },
      emblem(64),
      h('h1', null, 'Guild Mission Control'),
      h('p', { class: 'muted' }, 'Post missions, fill crew seats and answer calls for assistance.'),
      message ? h('p', { class: 'form-error', role: 'alert' }, message) : null,
      signedInWithoutAccess
        ? h('button', { class: 'button button-secondary button-large', type: 'button', onClick: signOut }, 'Sign out')
        : h('a', { class: 'button button-primary button-large', href: '/auth/login' }, 'Sign in with Discord'),
      h('p', { class: 'small-print' }, 'Sign-in uses your Discord account to confirm you are a member of the server. The site stores no Discord password or token.'),
    ),
  ));
}
