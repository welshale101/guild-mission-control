export type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, unknown>;

function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (Array.isArray(child)) append(parent, child);
    else if (child === null || child === undefined || child === false) continue;
    else parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Build an element. Text is always inserted as text nodes, never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key.startsWith('on') && typeof value === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key === 'class') {
        element.className = String(value);
      } else if (key === 'value' && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) {
        element.value = String(value);
      } else if (key === 'checked' && element instanceof HTMLInputElement) {
        element.checked = Boolean(value);
      } else if (value === true) {
        element.setAttribute(key, '');
      } else {
        element.setAttribute(key, String(value));
      }
    }
  }
  append(element, children);
  return element;
}

export function clear(element: Element, ...children: Child[]): void {
  element.replaceChildren();
  append(element, children);
}

const svgNs = 'http://www.w3.org/2000/svg';
const icons: Record<string, string[]> = {
  bell: ['M6 9a6 6 0 1 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9Z', 'M10 20a2 2 0 0 0 4 0'],
  plus: ['M12 5v14M5 12h14'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7v5l3 2'],
  pin: ['M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z', 'M12 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z'],
  alert: ['M12 3 2 20h20L12 3Z', 'M12 10v4M12 17.5v.5'],
  close: ['M6 6l12 12M18 6 6 18'],
  back: ['M15 5l-7 7 7 7'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 5v6h-6'],
  download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  minus: ['M5 12h14'],
  user: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4 21a8 8 0 0 1 16 0'],
  menu: ['M4 7h16M4 12h16M4 17h16'],
};

export function icon(name: keyof typeof icons | string, size = 18): SVGSVGElement {
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of icons[name] ?? []) {
    const path = document.createElementNS(svgNs, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

/** Checklist mark shared by the navigation and sign-in screen. */
export function emblem(size = 34): SVGSVGElement {
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 34 34');
  svg.setAttribute('aria-hidden', 'true');
  const frame = document.createElementNS(svgNs, 'rect');
  frame.setAttribute('x', '1');
  frame.setAttribute('y', '1');
  frame.setAttribute('width', '32');
  frame.setAttribute('height', '32');
  frame.setAttribute('rx', '8');
  frame.setAttribute('fill', '#152235');
  frame.setAttribute('stroke', '#478199');
  const checks = document.createElementNS(svgNs, 'path');
  checks.setAttribute('d', 'M8 12l2 2 4-4M8 22l2 2 4-4');
  checks.setAttribute('fill', 'none');
  checks.setAttribute('stroke', '#5ED3DA');
  checks.setAttribute('stroke-width', '2');
  checks.setAttribute('stroke-linecap', 'round');
  checks.setAttribute('stroke-linejoin', 'round');
  const lines = document.createElementNS(svgNs, 'path');
  lines.setAttribute('d', 'M18 12h8m-8 10h8');
  lines.setAttribute('stroke', '#A8B9CC');
  lines.setAttribute('stroke-width', '2');
  lines.setAttribute('stroke-linecap', 'round');
  svg.append(frame, checks, lines);
  return svg;
}
