// @ts-check
// Like the eslint.config.js of the Hypersona demo repositories, for plain JavaScript. Keep the rules in step.
import js from '@eslint/js'
import globals from 'globals'

export default [
  { ignores: ['node_modules/**', 'test/e2e/node_modules/**'] },
  js.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  },
]
