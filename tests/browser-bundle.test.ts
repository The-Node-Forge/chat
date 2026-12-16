import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

describe('browser bundle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'node-chat-bundle-'));
  const outfile = join(dir, 'element.js');

  beforeAll(() => {
    buildSync({
      entryPoints: ['src/browser.ts'],
      bundle: true,
      format: 'iife',
      minify: true,
      target: 'es2020',
      outfile,
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('is built and small', () => {
    expect(statSync(outfile).size).toBeLessThan(40 * 1024);
  });

  it('defines node-chat when evaluated', () => {
    const dom = new JSDOM('<!doctype html><body></body>', {
      runScripts: 'outside-only',
    });
    dom.window.eval(readFileSync(outfile, 'utf8'));
    expect(dom.window.customElements.get('node-chat')).toBeDefined();
  });
});
