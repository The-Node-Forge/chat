const SCOPE = '[data-node-chat]:not([unstyled])';

// every selector is wrapped in :where() so specificity stays zero
function rule(selectors: string[], body: string): string {
  const list = selectors
    .map((s) => `:where(${SCOPE}${s ? ` ${s}` : ''})`)
    .join(',\n');
  return `${list} {\n  ${body}\n}\n`;
}

const p = (name: string): string => `[data-part~="${name}"]`;

export const DEFAULT_CSS: string = [
  rule(
    [''],
    '--chat-accent: #4f46e5; --chat-accent-fg: #ffffff; --chat-bg: #ffffff; --chat-fg: #111827; --chat-muted: #f3f4f6; --chat-radius: 12px; --chat-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; --chat-height: 480px;',
  ),
  `@media (prefers-color-scheme: dark) {\n${rule(
    [''],
    '--chat-accent: #818cf8; --chat-accent-fg: #111827; --chat-bg: #111827; --chat-fg: #f3f4f6; --chat-muted: #1f2937;',
  )}}
`,
  rule(
    [''],
    'display: block; box-sizing: border-box; font-family: var(--chat-font); font-size: 14px; line-height: 1.5; color: var(--chat-fg);',
  ),
  rule(['*'], 'box-sizing: border-box;'),
  rule(
    [p('root'), p('inbox')],
    'display: flex; flex-direction: column; height: var(--chat-height); background: var(--chat-bg); color: var(--chat-fg); border: 1px solid color-mix(in srgb, var(--chat-fg) 15%, transparent); border-radius: var(--chat-radius); overflow: hidden;',
  ),
  rule(
    [p('header')],
    'display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid color-mix(in srgb, var(--chat-fg) 12%, transparent);',
  ),
  rule(
    [p('title')],
    'flex: 1; margin: 0; font-size: 15px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
  ),
  rule(
    [p('back'), p('loadMore')],
    'cursor: pointer; font: inherit; color: var(--chat-accent); background: transparent; border: 0; border-radius: 6px; padding: 4px 8px;',
  ),
  rule([p('loadMore')], 'align-self: center; flex: none;'),
  rule(
    [p('list')],
    'flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; padding: 12px; overflow-y: auto; overscroll-behavior: contain;',
  ),
  rule(
    [p('empty')],
    'margin: auto; padding: 16px; text-align: center; opacity: 0.6;',
  ),
  rule(
    [p('bubble')],
    'max-width: 80%; padding: 8px 12px; border-radius: var(--chat-radius); background: var(--chat-muted); color: var(--chat-fg); align-self: flex-start; overflow-wrap: anywhere; white-space: pre-wrap;',
  ),
  rule([p('bubbleOther')], 'align-self: flex-start;'),
  rule(
    [p('bubbleOwn')],
    'align-self: flex-end; background: var(--chat-accent); color: var(--chat-accent-fg);',
  ),
  rule(
    [p('system')],
    'align-self: center; font-size: 12px; opacity: 0.6; text-align: center; overflow-wrap: anywhere;',
  ),
  rule([p('author')], 'font-size: 12px; font-weight: 600; opacity: 0.75;'),
  rule([p('time'), p('status'), p('seen')], 'font-size: 11px; opacity: 0.6;'),
  rule(
    [p('typing')],
    'padding: 0 12px 4px; font-size: 12px; font-style: italic; opacity: 0.65;',
  ),
  rule(
    [p('form')],
    'position: sticky; bottom: 0; display: flex; gap: 8px; padding: 10px 12px; background: var(--chat-bg); border-top: 1px solid color-mix(in srgb, var(--chat-fg) 12%, transparent);',
  ),
  rule(
    [p('input')],
    'flex: 1; min-width: 0; font: inherit; color: inherit; background: var(--chat-bg); padding: 8px 12px; border: 1px solid color-mix(in srgb, var(--chat-fg) 25%, transparent); border-radius: var(--chat-radius);',
  ),
  rule(
    [p('sendButton')],
    'cursor: pointer; font: inherit; font-weight: 600; color: var(--chat-accent-fg); background: var(--chat-accent); border: 0; border-radius: var(--chat-radius); padding: 8px 16px;',
  ),
  rule([`${p('sendButton')}:disabled`], 'cursor: not-allowed; opacity: 0.5;'),
  rule(
    [
      `${p('input')}:focus-visible`,
      `${p('sendButton')}:focus-visible`,
      `${p('back')}:focus-visible`,
      `${p('loadMore')}:focus-visible`,
      `${p('roomItem')}:focus-visible`,
    ],
    'outline: 2px solid var(--chat-accent); outline-offset: 2px;',
  ),
  rule(
    [p('error')],
    'margin: 0 12px 8px; padding: 6px 10px; font-size: 13px; color: #b91c1c; background: #fee2e2; border-radius: 8px;',
  ),
  `@media (prefers-color-scheme: dark) {\n${rule([p('error')], 'color: #fecaca; background: #7f1d1d;')}}
`,
  rule([p('inbox')], 'overflow-y: auto;'),
  rule([p('roomList')], 'margin: 0; padding: 0; list-style: none;'),
  rule(
    [p('roomItem')],
    'display: flex; align-items: center; gap: 8px; width: 100%; padding: 10px 12px; text-align: left; font: inherit; color: inherit; background: transparent; border: 0; border-bottom: 1px solid color-mix(in srgb, var(--chat-fg) 10%, transparent); cursor: pointer;',
  ),
  rule(
    [`${p('sendButton')}:hover`, `${p('back')}:hover`, `${p('loadMore')}:hover`],
    'filter: brightness(0.92);',
  ),
  rule([`${p('roomItem')}:hover`], 'background: var(--chat-muted);'),
  rule(
    [p('roomName')],
    'flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
  ),
  rule(
    [p('roomPreview')],
    'flex: 2; min-width: 0; opacity: 0.65; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
  ),
  rule(
    [p('unreadBadge')],
    'min-width: 20px; padding: 0 6px; font-size: 12px; font-weight: 600; line-height: 20px; text-align: center; color: var(--chat-accent-fg); background: var(--chat-accent); border-radius: 999px;',
  ),
].join('');

const STYLE_ID = 'node-chat-styles';

export function ensureStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = DEFAULT_CSS;
  doc.head.insertBefore(style, doc.head.firstChild);
}
