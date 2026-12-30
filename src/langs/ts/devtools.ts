import type { DevTools } from '../../core/pack.js';

/**
 * The tools a TypeScript component installs at exactly these versions: every package the
 * generated configs load, and every program the checks run. A unit test keeps them equal to
 * Talos's own lockfile, so Talos holds itself to the versions it hands out.
 */
export const TS_DEV_TOOLS: DevTools = {
  manager: 'npm',
  packages: {
    '@eslint-community/eslint-plugin-eslint-comments': '4.8.1',
    '@eslint/js': '10.0.1',
    '@stryker-mutator/core': '10.2.0',
    '@stryker-mutator/vitest-runner': '10.2.0',
    '@stylistic/eslint-plugin': '6.1.1',
    '@vitest/coverage-v8': '5.1.2',
    'dependency-cruiser': '18.9.1',
    eslint: '10.17.0',
    'eslint-plugin-import-x': '4.17.1',
    'eslint-plugin-sonarjs': '4.2.3',
    'eslint-plugin-unicorn': '81.0.2',
    globals: '17.15.1',
    knip: '6.58.0',
    prettier: '3.10.3',
    'type-coverage': '2.31.3',
    typescript: '6.0.3',
    'typescript-eslint': '8.77.0',
    vitest: '5.1.2',
  },
};
