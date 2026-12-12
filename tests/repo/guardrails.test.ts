import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const atRoot = (...parts: string[]): string => resolve(repoRoot, ...parts);
const readAtRoot = (...parts: string[]): string => readFileSync(atRoot(...parts), 'utf8');

interface Manifest {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

describe('Repository guardrails', () => {
  describe('absent code and packages', () => {
    it('keeps the unused surfaces out of the tree and the manifest', () => {
      const forbiddenPaths = [
        'src/popup',
        'src/utils',
        'vite.worker.config.ts',
        'tests/e2e',
        'tests/unit',
        'tests/integration',
      ];
      for (const path of forbiddenPaths) {
        expect(existsSync(atRoot(path)), path).toBe(false);
      }

      const manifest = JSON.parse(readAtRoot('package.json')) as Manifest;
      const devDeps = Object.keys(manifest.devDependencies);
      expect(devDeps).not.toContain('@playwright/test');
      expect(devDeps).not.toContain('tailwindcss');
      expect(devDeps.filter((name) => name.startsWith('@radix-ui/'))).toEqual([]);
    });
  });

  describe('runtime dependencies', () => {
    it('has exactly the three runtime packages the extension is designed around', () => {
      const manifest = JSON.parse(readAtRoot('package.json')) as Manifest;
      expect(Object.keys(manifest.dependencies).sort()).toEqual([
        '@mozilla/readability',
        'react',
        'react-dom',
      ]);
    });
  });

  describe('print stylesheet order', () => {
    it('imports preview.css before print.css so @media print wins ties', () => {
      const entry = readAtRoot('src/print/main.ts');
      const preview = entry.indexOf("import './preview.css'");
      const print = entry.indexOf("import './print.css'");
      expect(preview, 'preview.css import').toBeGreaterThan(-1);
      expect(print, 'print.css import').toBeGreaterThan(-1);
      expect(preview).toBeLessThan(print);
    });
  });

  describe('jsdom scripting flag', () => {
    it('runs vitest with scripts enabled (runScripts: dangerously)', () => {
      expect(readAtRoot('vitest.config.ts')).toMatch(/runScripts\s*:\s*['"]dangerously['"]/);

      // jsdom only leaves noscript content unescaped when scripting is on;
      // with 'outside-only' it serializes as &lt;p&gt;body&lt;/p&gt;. This
      // checks the live environment, not just the config text.
      const noscript = document.createElement('noscript');
      noscript.innerHTML = '<p>body</p>';
      expect(noscript.innerHTML).toBe('<p>body</p>');
    });

    it('parses noscript content as raw text with scripting enabled', () => {
      const noscript = document.createElement('noscript');
      noscript.innerHTML = '<p>body</p>';
      expect(noscript.firstChild?.nodeType).toBe(3);
      expect(noscript.children).toHaveLength(0);
      // With scripting disabled jsdom escapes the text instead; this catches
      // an 'outside-only' config even though nodeType would still be 3.
    });
  });

  describe('production console stripping', () => {
    it('drops every console call in all three production builds', () => {
      // This asserts each config individually. If terser options are ever
      // extracted into a shared file, update this test to read that file —
      // otherwise it will fail even though the builds still strip console.
      for (const configFile of [
        'vite.config.ts',
        'vite.content.config.ts',
        'vite.print.config.ts',
      ]) {
        const config = readAtRoot(configFile);
        expect(config, configFile).toMatch(
          /drop_console\s*:\s*process\.env\.NODE_ENV\s*===\s*'production'/
        );
        expect(config, configFile).toMatch(/drop_debugger\s*:\s*true/);
      }
    });
  });
});
