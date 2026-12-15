import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // eslint-plugin-react's "detect" setting calls context.getFilename(), which ESLint 10 removed.
  // Naming the installed React major avoids that call; keep it in step with package.json.
  { settings: { react: { version: '19.3' } } },
  // Type-aware rules that catch real defects. The typescript-eslint plugin and parser come from the Next.js
  // TypeScript config above; projectService gives the rules the same type information as `tsc --noEmit`.
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          // node:test runs every test() and describe() itself and reports their failures.
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] }
          ]
        }
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error'
    }
  },
  globalIgnores([
    '.next/**',
    'dist/**',
    'out/**',
    'build/**',
    'portable-launcher/wwwroot/**',
    'AUDIT-Portable/**',
    'InformationSystemUserTracker-Portable/**',
    'next-env.d.ts'
  ])
]);

export default eslintConfig;
