/* Conservative lint config. The goal is to catch dead imports / unused vars
 * and prevent silent type-safety regressions. Style is delegated to
 * Prettier — eslint is not a formatter here. */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: {
    node: true,
    es2022: true,
  },
  ignorePatterns: ['dist/', 'node_modules/', '*.d.ts', 'corpus/', 'tests/'],
  rules: {
    // Keep accidental `any` usage visible in CI without blocking local exploration.
    '@typescript-eslint/no-explicit-any': 'warn',
    // Unused-vars: warn, not error, but underscore-prefixed are intentional.
    '@typescript-eslint/no-unused-vars': [
      'error',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
    ],
    // The codebase intentionally uses `unknown` casts in a few places to
    // bridge babel's loose types — don't fight that.
    '@typescript-eslint/no-non-null-assertion': 'off',
  },
};
