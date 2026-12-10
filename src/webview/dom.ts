// DOM helpers shared by the review page and the Overview page: building elements, sanitizing
// HTML from GitHub and notebooks, codicons, and relative times.
import DOMPurify from 'dompurify';

export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) {
      continue;
    }
    if (k === 'class') {
      el.className = String(v);
    } else if (k === 'html') {
      el.innerHTML = sanitize(String(v));
    } else if (k === 'text') {
      el.textContent = String(v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2), v as EventListener);
    } else if (k === 'data') {
      for (const [dk, dv] of Object.entries(v as Record<string, unknown>)) {
        if (dv !== undefined) {
          el.dataset[dk] = String(dv);
        }
      }
    } else {
      el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const kid of kids) {
    if (kid !== null && kid !== undefined && kid !== false) {
      el.append(kid);
    }
  }
  return el;
}

/** The folder that relative image paths resolve against: the local file's folder, as a webview URL. */
let imageBase: string | undefined;

export function setImageBase(base: string | undefined): void {
  imageBase = base;
}

DOMPurify.addHook('afterSanitizeAttributes', node => {
  const src = node.tagName === 'IMG' ? node.getAttribute('src') : null;
  // Only a relative path: not a URL with a scheme, a root path or a fragment.
  if (imageBase && src && !/^([a-z][a-z0-9+.-]*:|[/#])/i.test(src)) {
    node.setAttribute('src', new URL(src, imageBase).href);
  }
});

/** Fast check for highlight.js output: only `<span class="hljs-...">` and `</span>` tags, with no other markup. */
const SAFE_HLJS = /^[^<]*(?:(?:<span class="(?:hljs|language)-[\w -]+">|<\/span>)[^<]*)*$/;
const SANITIZE_CACHE_SIZE = 256;
const sanitizeCache = new Map<string, string>();
const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function sanitize(html: string): string {
  if (SAFE_HLJS.test(html)) {
    return html;
  }
  const key = `${imageBase ?? ''}\u0000${html}`;
  const hit = sanitizeCache.get(key);
  if (hit !== undefined) {
    sanitizeCache.delete(key);
    sanitizeCache.set(key, hit);
    return hit;
  }
  const clean = DOMPurify.sanitize(html, { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form', 'input', 'button'] });
  if (html.length <= 200_000) {
    if (sanitizeCache.size >= SANITIZE_CACHE_SIZE) {
      sanitizeCache.delete(sanitizeCache.keys().next().value!);
    }
    sanitizeCache.set(key, clean);
  }
  return clean;
}

/** SVGs of the codicons in icons.json, put in at build time. */
declare const __ICONS__: Record<string, string>;

export function icon(name: string): HTMLElement {
  const el = h('span', { class: `codicon codicon-${name}`, 'aria-hidden': 'true' });
  el.innerHTML = __ICONS__[name] ?? '';
  return el;
}

export function button(label: Child | Child[], onclick: (e: MouseEvent) => void, props: Record<string, unknown> = {}): HTMLButtonElement {
  return h('button', { type: 'button', ...props, onclick }, ...(Array.isArray(label) ? label : [label]));
}

export function timeAgo(iso?: string): string {
  if (!iso) {
    return '';
  }
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) {
      return relativeTime.format(Math.round(seconds / size), unit);
    }
  }
  return 'just now';
}


/** Where the text selection in `root` is: each end as the path of child indexes to its node, and the node's text. */
export interface SavedSelection {
  ends: { path: number[]; offset: number; text: string | null }[];
}

function pathTo(root: Node, node: Node): number[] | undefined {
  const path: number[] = [];
  for (let n: Node | null = node; n !== root; n = n.parentNode) {
    if (!n?.parentNode) {
      return undefined;
    }
    path.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
  }
  return path;
}

/**
 * The text the reader selected in `root`, kept so that `restoreSelection` can select it again after
 * the page is drawn again: a page drawn from scratch loses the selection, and Copy then copies nothing.
 * A selection in a text box is left to the caller.
 */
export function saveSelection(root: Node): SavedSelection | undefined {
  const sel = window.getSelection();
  if (document.activeElement?.matches('textarea, input') || !sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) {
    return undefined;
  }
  const ends = [[sel.anchorNode, sel.anchorOffset], [sel.focusNode, sel.focusOffset]] as const;
  const saved: SavedSelection = { ends: [] };
  for (const [node, offset] of ends) {
    const path = pathTo(root, node);
    if (!path) {
      return undefined;
    }
    saved.ends.push({ path, offset, text: node.textContent });
  }
  return saved;
}

/** Selects the saved text again, if the page drawn again has the same nodes with the same text there. */
export function restoreSelection(root: Node, saved: SavedSelection | undefined): void {
  if (!saved) {
    return;
  }
  const nodes: Node[] = [];
  for (const end of saved.ends) {
    let node: Node | undefined = root;
    for (const i of end.path) {
      node = node?.childNodes[i];
    }
    if (!node || node.textContent !== end.text) {
      return;
    }
    nodes.push(node);
  }
  window.getSelection()?.setBaseAndExtent(nodes[0], saved.ends[0].offset, nodes[1], saved.ends[1].offset);
}

/**
 * Calls `onChange` when VS Code changes the colour theme, which it does through the body's classes.
 * The page's own classes on the body (`nav-target`, `with-map`…) change too, and are left out.
 */
export function onThemeChange(onChange: () => void): void {
  const theme = () => [...document.body.classList].filter(c => c.startsWith('vscode-')).sort().join(' ');
  let last = theme();
  new MutationObserver(() => {
    const now = theme();
    if (now !== last) {
      last = now;
      onChange();
    }
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
}
