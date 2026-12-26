// Copy to vibeubi.config.mjs in a trusted project and adapt these globs.
// This example is build-only. It has no production credentials or deploy action.
const node = process.execPath
export default {
  coverageGap: {
    claims: [{ id: 'cart-flow', covers: ['src/cart/**'], selfPaths: ['tests/cart/**'] }],
    evidence: ['tests/**/*.test.mjs'],
  },
  delivery: {
    concurrency: 2,
    recordBaseline: false,
    testInputs: ['tests/**'],
    features: [
      { id: 'app', covers: ['src/**', 'package*.json', 'scripts/**', 'vibeubi.config.mjs', '.gitignore'], steps: ['web', 'cart', 'search'] },
      { id: 'cart-tests', covers: ['tests/cart/**'], steps: ['cart'] },
      { id: 'search-tests', covers: ['tests/search/**'], steps: ['search'] },
      { id: 'helpers', covers: ['tests/helpers/**'], steps: ['cart', 'search'] },
    ],
    steps: [
      { id: 'web', phase: 'build', prepare: true, reuse: true,
        cmd: [node, 'scripts/build.mjs'], outputs: ['dist'] },
      ...['cart', 'search'].map(area => ({
        id: area, phase: 'offline-test', after: ['web'], parallel: true,
        prepare: true, reuseTests: true, expectsTests: true,
        cmd: [node, '--test', '--test-reporter=tap'],
        // Each suite also depends on its helpers and every non-test input.
        inputs: ['**', area === 'cart' ? '!tests/search/**' : '!tests/cart/**'],
        testFiles: [`tests/${area}/**/*.test.mjs`],
      })),
    ],
  },
}
