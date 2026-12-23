// ESLint flat config for the whole monorepo.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // Unused variables are errors, except ones deliberately prefixed with _
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // Type-only imports must use `import type` (matches verbatimModuleSyntax)
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'warn',
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // Browser apps: browser globals, and the rules of hooks.
    files: ['apps/frontend/**/*.{ts,tsx}'],
    ...reactHooks.configs.flat.recommended,
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // Plain scripts a frontend serves as-is (public/): browser globals.
    files: ['apps/frontend/*/public/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // CLI scripts may print to the console
    files: ['**/cli/**', 'scripts/**'],
    rules: { 'no-console': 'off' },
  },
  // Must be last: turns off rules that conflict with Prettier formatting
  prettier,
);
