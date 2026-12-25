// Deliberately small: these rules catch what a multi-file CommonJS codebase
// gets wrong silently — a name used without being required, and a require
// nothing uses. Style is not linted.
const globals = require('globals');

const rules = {
  'no-undef': 'error',
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
  'no-dupe-keys': 'error',
  'no-dupe-class-members': 'error',
  'no-redeclare': 'error',
  'no-const-assign': 'error',
  'no-unreachable': 'error',
};

module.exports = [
  { ignores: ['node_modules/**', '.claude/**', '.tmux-agents/**'] },
  {
    files: ['extension.js', 'src/**/*.js', 'bin/**', 'test/**/*.js', 'eslint.config.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: globals.node },
    rules,
  },
  {
    files: ['media/**/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: { ...globals.browser, acquireVsCodeApi: 'readonly' } },
    rules,
  },
];
