import { renderHelp, renderPreferences, renderProfile, renderSignIn, signOut } from './account.js';
import { api, handleUnauthorized } from './api.js';
import { renderConsole } from './console.js';
import { clear, emblem, h, icon } from './dom.js';
import { renderList } from './lists.js';
import { renderMission } from './mission.js';
import { renderPost } from './post.js';
import type { Session } from './types.js';
import { avatar, errorPanel, loading } from './ui.js';

export interface Context {
  viewer: NonNullable<Session['viewer']>;
  categories: string[];
  boardConfigured: boolean;
  forumUrl: string | null;
  backHref: string;
  backLabel: string;
  /** False once the user has navigated away from the view that received this context. */
  current(): boolean;
  navigate(hash: string): void;
}

const app = document.getElementById('app') as HTMLElement;
let session: Session | null = null;
let sessionRequest: Promise<Session> | null = null;
let renderId = 0;
let back = { href: '#/', label: 'Mission Board' };
let closeMenu: (restoreFocus?: boolean) => void = () => {};
document.addEventListener('click', () => closeMenu());
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenu(true); });

function parseRoute(): { parts: string[]; params: URLSearchParams } {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path = '', search = ''] = raw.split('?');
  const params = new URLSearchParams(search);
  try {
    return { parts: path.split('/').filter(Boolean).map((part) => decodeURIComponent(part)), params };
  } catch {
    return { parts: ['invalid-route'], params };
  }
}

function navLink(href: string, label: string, active: boolean): HTMLElement {
  return h('a', { href, class: active ? 'nav-link nav-link-on' : 'nav-link', 'aria-current': active ? 'page' : null }, label);
}

function shell(viewer: NonNullable<Session['viewer']>, section: string): { main: HTMLElement } {
  const menu = h('div', { id: 'user-menu', class: 'user-menu', hidden: true },
    h('a', { href: '#/profile' }, 'Player Profile'),
    h('a', { href: '#/notifications' }, 'Notification Preferences'),
    h('a', { href: '#/help' }, 'Help and Instructions'),
    viewer.moderator ? h('a', { href: '#/console' }, 'Staff console') : null,
    h('button', { type: 'button', onClick: signOut }, 'Sign out'),
  );
  const toggle = h('button', { class: 'user-button', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'user-menu', 'aria-label': `Open account options for ${viewer.name}` },
    avatar(viewer, 'medium'), h('span', { class: 'user-name' }, viewer.name));
  toggle.addEventListener('click', (event) => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    toggle.setAttribute('aria-expanded', String(!menu.hidden));
  });
  closeMenu = (restoreFocus) => {
    if (menu.hidden) return;
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) toggle.focus();
  };
  const main = h('main', { id: 'content', class: section === 'console' ? 'content content-wide' : 'content', tabindex: '-1' });
  clear(app,
    h('a', { class: 'skip', href: '#content', onClick: (event: Event) => { event.preventDefault(); main.focus(); } }, 'Skip to content'),
    h('header', { class: 'topbar' },
      h('a', { class: 'brand', href: '#/' }, emblem(34), h('span', { class: 'brand-name' }, 'Guild Mission Control')),
      h('nav', { class: 'nav', 'aria-label': 'Main' },
        navLink('#/', 'Mission Board', section === 'board'),
        navLink('#/mine', 'My Missions', section === 'mine'),
        navLink('#/history', 'History', section === 'history'),
        navLink('#/profile', 'Player Profile', section === 'profile'),
        viewer.moderator ? navLink('#/console', 'Console', section === 'console') : null,
      ),
      h('div', { class: 'topbar-actions' },
        h('a', { class: 'icon-button', href: '#/notifications', 'aria-label': 'Notification preferences', title: 'Notification preferences' }, icon('bell', 20)),
        h('a', { class: 'button button-primary', href: '#/post' }, icon('plus', 16), 'Post Mission'),
        h('div', { class: 'user' }, toggle, menu),
      ),
    ),
    main,
  );
  return { main };
}

function loadSession(): Promise<Session> {
  sessionRequest ??= api<Session>('/api/session').finally(() => { sessionRequest = null; });
  return sessionRequest;
}

async function route(): Promise<void> {
  const id = ++renderId;
  const { parts, params } = parseRoute();
  const [first = '', ...rest] = parts;
  if (!session) {
    clear(app, loading('Connecting'));
    try {
      const connected = await loadSession();
      if (id !== renderId) return;
      session ??= connected;
    } catch (error) {
      if (id === renderId) clear(app, h('main', { class: 'content' }, errorPanel(error, () => { void route(); })));
      return;
    }
  }
  if (id !== renderId) return;
  if (!session?.signedIn || first === 'signin') {
    if (session?.signedIn && session.access) {
      location.hash = '#/';
      return;
    }
    renderSignIn(app, params.get('error'));
    return;
  }
  if (!session.access || !session.viewer) {
    renderSignIn(app, null, true);
    return;
  }
  const viewer = session.viewer;
  const section = first === '' ? 'board' : first === 'mission' || first === 'post' ? 'board' : first;
  const { main } = shell(viewer, section);
  if (id > 1) main.focus({ preventScroll: true });
  const context: Context = {
    viewer,
    categories: session.categories ?? [],
    boardConfigured: session.board?.configured ?? false,
    forumUrl: session.board?.forumUrl ?? null,
    backHref: back.href,
    backLabel: back.label,
    current: () => id === renderId,
    navigate: (hash) => { location.hash = hash; },
  };
  document.title = 'Guild Mission Control';
  if (first === '' || first === 'mine' || first === 'history') {
    const view = first === '' ? 'active' : first;
    back = { href: first === '' ? '#/' : `#/${first}`, label: first === '' ? 'Mission Board' : first === 'mine' ? 'My Missions' : 'Mission History' };
    await renderList(main, context, view);
  } else if (first === 'mission' && rest[0]) {
    await renderMission(main, context, rest[0]);
  } else if (first === 'post') {
    back = { href: '#/', label: 'Mission Board' };
    renderPost(main, context);
  } else if (first === 'profile') {
    await renderProfile(main, context);
  } else if (first === 'notifications') {
    await renderPreferences(main, context);
  } else if (first === 'help') {
    renderHelp(main);
  } else if (first === 'console') {
    back = { href: `#/console${rest[0] === 'missions' ? '/missions' : ''}`, label: 'Staff console' };
    await renderConsole(main, context, rest, params);
  } else {
    clear(main, h('div', { class: 'empty' }, h('p', null, 'That page does not exist.'), h('a', { class: 'button button-secondary', href: '#/' }, 'Go to the Mission Board')));
  }
}

handleUnauthorized(() => {
  session = { signedIn: false };
  if (!location.hash.startsWith('#/signin')) location.hash = '#/signin';
});

window.addEventListener('hashchange', () => {
  void route();
  window.scrollTo(0, 0);
});
void route();
