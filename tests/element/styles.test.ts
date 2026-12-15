/**
 * @jest-environment jsdom
 */
import { DEFAULT_CSS, ensureStyles } from '../../src/element/styles';
import { PARTS, applyPart } from '../../src/element/class-names';
import type { ClassNames } from '../../src/element/class-names';

function selectorsOf(css: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    const sel = m[1].trim();
    if (sel.startsWith('@')) continue;
    out.push(...sel.split(/,(?![^(]*\))/).map((s) => s.trim()));
  }
  return out;
}

describe('DEFAULT_CSS', () => {
  it('has only zero-specificity :where() rules scoped to the element', () => {
    const sels = selectorsOf(DEFAULT_CSS);
    expect(sels.length).toBeGreaterThan(20);
    for (const s of sels) {
      expect(s.startsWith(':where(')).toBe(true);
      expect(s).toContain('[data-node-chat]:not([unstyled])');
      expect(s.endsWith(')')).toBe(true);
    }
  });

  it('defines variables and a dark scheme', () => {
    for (const v of ['accent', 'bg', 'fg', 'muted', 'radius', 'font', 'height']) {
      expect(DEFAULT_CSS).toContain(`--chat-${v}`);
    }
    expect(DEFAULT_CSS).toContain('prefers-color-scheme: dark');
    expect(DEFAULT_CSS).not.toContain('!important');
    expect(DEFAULT_CSS).not.toContain('@layer');
  });

  it('styles every part', () => {
    for (const p of PARTS) expect(DEFAULT_CSS).toContain(`[data-part="${p}"]`);
  });
});

describe('ensureStyles', () => {
  beforeEach(() => {
    document.head.innerHTML = '<meta charset="utf-8">';
  });

  it('inserts one style element first in head, once', () => {
    ensureStyles(document);
    ensureStyles(document);
    const styles = document.head.querySelectorAll('style#node-chat-styles');
    expect(styles).toHaveLength(1);
    expect(document.head.firstElementChild).toBe(styles[0]);
    expect(styles[0].textContent).toBe(DEFAULT_CSS);
  });
});

describe('applyPart', () => {
  it('sets data-part and replaces only its own classes', () => {
    const el = document.createElement('div');
    applyPart(el, 'bubble', { bubble: 'bg-indigo-600  rounded-xl' });
    expect(el.getAttribute('data-part')).toBe('bubble');
    expect(el.className).toBe('bg-indigo-600 rounded-xl');
    el.classList.add('other');
    applyPart(el, 'bubble', { bubble: 'bg-red-500' });
    expect(el.classList.contains('bg-indigo-600')).toBe(false);
    expect(el.classList.contains('rounded-xl')).toBe(false);
    expect(el.classList.contains('other')).toBe(true);
    expect(el.classList.contains('bg-red-500')).toBe(true);
  });

  it('keeps classes another party also added', () => {
    const el = document.createElement('div');
    el.classList.add('shared');
    applyPart(el, 'root', { root: 'shared a' });
    applyPart(el, 'root', {});
    expect(el.classList.contains('shared')).toBe(true);
    expect(el.classList.contains('a')).toBe(false);
  });

  it('ignores unknown keys and handles missing classes', () => {
    const el = document.createElement('div');
    applyPart(el, 'root', { nope: 'x' } as unknown as ClassNames);
    expect(el.getAttribute('data-part')).toBe('root');
    expect(el.className).toBe('');
  });
});
