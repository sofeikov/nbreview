// The stack controls both pages share: the stepper (previous layer, "3 of 4" with the stack map in
// a popover, next layer) and the stack map itself, which the Overview also shows as a card. A
// large stack folds into rows around the current layer (see core/stack.ts).
import { stackNeighbours, stackRows, type StackPrVM, type StackVM } from '../core/stack.ts';
import { button, h, icon, type Child } from './dom.ts';

type Fold = 'above' | 'below' | 'merged';

export interface StackControls {
  /** The stepper, for a toolbar or header. */
  stepper(stack: StackVM): HTMLElement;
  /** The stack map as a card, for the Overview's sidebar. */
  card(stack: StackVM): HTMLElement;
  /** Steps with `[` and `]`; true when the key was one of them. */
  key(e: KeyboardEvent, stack: StackVM | undefined): boolean;
}

/**
 * `go` opens a layer, `redraw` draws the page again after a fold or the popover changes, and
 * `foot` adds a line under the map in the popover.
 */
export function stackControls(go: (number: number) => void, redraw: () => void, foot?: () => Child[]): StackControls {
  let open = false;
  const folds = new Set<Fold>();
  let shown: number | undefined;
  // Folds opened on one layer don't carry over to the next.
  const seen = (stack: StackVM) => {
    if (shown !== stack.current) {
      shown = stack.current;
      folds.clear();
      open = false;
    }
  };

  const close = () => {
    if (open) {
      open = false;
      redraw();
    }
  };
  window.addEventListener('mousedown', e => {
    if (open && !(e.target as HTMLElement).closest('.stack-wrap')) {
      close();
    }
  });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      close();
    }
  });

  const step = (pr: StackPrVM | undefined, dir: 'below' | 'above') => {
    const label = dir === 'below' ? [icon('chevron-left'), pr ? `#${pr.number}` : ''] : [pr ? `#${pr.number}` : '', icon('chevron-right')];
    const where = dir === 'below' ? 'Previous in the stack' : 'Next in the stack';
    const keyName = dir === 'below' ? '[' : ']';
    return button(label, () => pr && go(pr.number), {
      class: `stack-step ${dir}`,
      disabled: !pr,
      title: pr ? `${where}: #${pr.number} ${pr.title} (${keyName})` : `No open pull request ${dir} this one`,
    });
  };

  function prIcon(pr: StackPrVM, current: boolean): HTMLElement {
    const [name, tone] = current ? ['eye', 'current']
      : pr.state === 'merged' ? ['git-merge', 'merged']
        : pr.state === 'closed' ? ['git-pull-request-closed', 'closed']
          : pr.review === 'APPROVED' ? ['pass-filled', 'approved']
            : pr.review === 'CHANGES_REQUESTED' ? ['request-changes', 'changes']
              : pr.state === 'draft' ? ['git-pull-request-draft', 'todo']
                : ['circle-large', 'todo'];
    const el = icon(name);
    el.classList.add(`stack-${tone}`);
    return el;
  }

  function map(stack: StackVM, inPopover: boolean): HTMLElement {
    const { below, above } = stackNeighbours(stack);
    const rows = stackRows(stack, folds);
    const toggle = (fold: Fold) => {
      folds.add(fold);
      redraw();
    };
    const foldText: Record<Fold, (n: number) => string> = {
      above: n => `${n} more above`,
      below: n => `${n} more below`,
      merged: n => `${n} merged or closed`,
    };
    return h('div', { class: 'stack-map' },
      h('div', { class: 'stack-head' },
        icon('layers'), h('b', { text: 'Stack' }),
        h('span', { class: 'muted', text: `${stack.prs.length} pull requests` }),
        !inPopover && h('span', { class: 'stack-nav' },
          button(icon('chevron-left'), () => below && go(below.number), { class: 'icon-btn', disabled: !below, title: below ? `Previous: #${below.number} ([)` : 'No open pull request below' }),
          button(icon('chevron-right'), () => above && go(above.number), { class: 'icon-btn', disabled: !above, title: above ? `Next: #${above.number} (])` : 'No open pull request above' }))),
      h('div', { class: 'stack-rows' },
        ...rows.map((row, i) => {
          const last = i === rows.length - 1;
          if (row.kind === 'fold') {
            return h('div', {
              class: `stack-row fold${last ? ' last' : ''}`, role: 'button', tabindex: '0', title: 'Show these pull requests',
              onclick: () => toggle(row.fold),
              onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(row.fold); } },
            }, h('span', { class: 'dot' }, icon('ellipsis')), h('span', { class: 'muted', text: foldText[row.fold](row.count) }));
          }
          const pr = row.pr;
          const current = pr.number === stack.current;
          const sub = [current ? 'This pull request' : '', pr.note, pr.files !== undefined ? `${pr.files} file${pr.files === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
          const act = () => !current && go(pr.number);
          return h('div', {
            class: `stack-row${current ? ' current' : ''}${last ? ' last' : ''}`,
            role: current ? undefined : 'button', tabindex: current ? undefined : '0',
            title: `#${pr.number} ${pr.title}`,
            onclick: act,
            onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act(); } },
          },
          h('span', { class: 'dot' }, prIcon(pr, current)),
          h('span', { class: 'stack-text' },
            h('span', { class: 'stack-line' }, h('span', { class: 'num', text: `#${pr.number}` }), h('span', { class: 'stack-title', text: pr.title })),
            h('span', { class: 'stack-sub' }, sub, pr.sameFile ? h('span', { class: 'stack-same', text: ' · also changes this file' }) : null)));
        })),
      h('div', { class: 'stack-base' }, icon('source-control'), 'into ', h('code', { text: stack.base })),
      inPopover && foot ? h('div', { class: 'stack-foot' }, ...foot()) : null);
  }

  return {
    stepper(stack) {
      seen(stack);
      const { below, above } = stackNeighbours(stack);
      const at = stack.prs.findIndex(p => p.number === stack.current) + 1;
      const wrap = h('span', { class: 'stack-wrap' },
        h('span', { class: 'stack-stepper' },
          step(below, 'below'),
          button([icon('layers'), `${at} of ${stack.prs.length}`, icon('chevron-down')], () => { open = !open; redraw(); }, {
            class: `stack-mid${open ? ' on' : ''}`, title: 'Show the stack', 'aria-expanded': open ? 'true' : 'false',
          }),
          step(above, 'above')),
        open ? h('div', { class: 'stack-pop' }, map(stack, true)) : null);
      if (open) {
        // In a long list, the current layer is in view when the popover opens.
        requestAnimationFrame(() => wrap.querySelector('.stack-row.current')?.scrollIntoView({ block: 'nearest' }));
      }
      return wrap;
    },
    card(stack) {
      seen(stack);
      return h('section', { class: 'card stack-card' }, map(stack, false));
    },
    key(e, stack) {
      if (!stack || (e.key !== '[' && e.key !== ']')) {
        return false;
      }
      const { below, above } = stackNeighbours(stack);
      const pr = e.key === '[' ? below : above;
      if (pr) {
        go(pr.number);
      }
      return true;
    },
  };
}
