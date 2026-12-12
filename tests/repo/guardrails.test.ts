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
    it('pins runScripts: dangerously in vitest.config.ts', () => {
      expect(readAtRoot('vitest.config.ts')).toMatch(/runScripts\s*:\s*['"]dangerously['"]/);
      // The guard is this config-text assertion, not a live-environment check.
      // vitest 4.1.12's jsdom environment already defaults runScripts to
      // 'dangerously', so deleting the explicit line leaves the live
      // environment unchanged and no runtime assertion can detect the removal.
      // What this pins is that the setting stays written down, so a future
      // vitest default change cannot silently turn scripting off — with it off,
      // noscript parses as an element instead of raw text and the extraction
      // tests would pass for the wrong reason.
    });
  });

  describe('production console stripping', () => {
    it('strips console in production because every build minifies with terser', async () => {
      // Assert each config individually. If terser options are ever extracted
      // into a shared file, update this test to read that file — otherwise it
      // will fail even though the builds still strip console.
      for (const configFile of [
        'vite.config.ts',
        'vite.content.config.ts',
        'vite.print.config.ts',
      ]) {
        const config = readAtRoot(configFile);
        // Vite's default esbuild minifier silently ignores terserOptions and
        // keeps every console call; pin the minifier so that can't slip in.
        expect(config, configFile).toMatch(/minify:\s*['"]terser['"]/);
        expect(config, configFile).toMatch(
          /drop_console\s*:\s*process\.env\.NODE_ENV\s*===\s*'production'/
        );
        expect(config, configFile).toMatch(/drop_debugger\s*:\s*true/);
      }

      // Prove the mechanism, not just the text: terser with these compress
      // options really does remove console calls and debugger statements.
      const { minify } = await import('terser');
      const stripped = await minify(
        "export const f = () => { console.log('a'); console.error('b'); console.debug('c'); debugger; return 1; };",
        {
          compress: {
            drop_console: true,
            drop_debugger: true,
            pure_funcs: ['console.debug', 'console.log'],
          },
        }
      );
      expect(stripped.code).not.toMatch(/\bconsole\./);
      expect(stripped.code).not.toMatch(/\bdebugger\b/);

      // Control: without drop_console the same input keeps its console call, so
      // this test fails if drop_console ever stops doing the stripping.
      const control = await minify("console.log('a');", { compress: { drop_console: false } });
      expect(control.code).toMatch(/console\.log/);
    });
  });
});
