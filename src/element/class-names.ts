export const PARTS = [
  'root',
  'header',
  'title',
  'back',
  'list',
  'empty',
  'loadMore',
  'bubble',
  'bubbleOwn',
  'bubbleOther',
  'system',
  'author',
  'time',
  'status',
  'seen',
  'typing',
  'form',
  'input',
  'sendButton',
  'error',
  'inbox',
  'roomList',
  'roomItem',
  'roomName',
  'roomPreview',
  'unreadBadge',
] as const;

export type Part = (typeof PARTS)[number];
export type ClassNames = Partial<Record<Part, string>>;

// classes this module added, per element
const applied = new WeakMap<HTMLElement, string[]>();

function split(value: string | undefined): string[] {
  return value ? value.split(/\s+/).filter(Boolean) : [];
}

export function applyPart(
  el: HTMLElement,
  part: Part | readonly Part[],
  classNames: ClassNames,
): void {
  const parts = typeof part === 'string' ? [part] : part;
  el.setAttribute('data-part', parts.join(' '));
  const previous = applied.get(el) ?? [];
  if (previous.length) el.classList.remove(...previous);
  const wanted = parts.flatMap((name) =>
    split(
      Object.prototype.hasOwnProperty.call(classNames, name)
        ? classNames[name]
        : undefined,
    ),
  );
  // only track classes that weren't already on the element
  const added = [...new Set(wanted)].filter((c) => !el.classList.contains(c));
  if (wanted.length) el.classList.add(...wanted);
  applied.set(el, added);
}
