// Runs the Python key-resolution tests for scripts/review/gemini_review.py under node's test runner.
// Skipped on Windows: the fakes are sh scripts. -B: no __pycache__ in the tree (-I ignores PYTHONDONTWRITEBYTECODE).
// Run: node scripts/review/gemini_review_py.test.mjs
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

if (process.platform === 'win32') {
  console.log('SKIPPED on win32: the Python key tests use sh fakes; they run on ubuntu CI and on a Mac')
  process.exit(0)
}

const root = fileURLToPath(new URL('../../', import.meta.url))
const r = spawnSync('python3', ['-I', '-B', '-m', 'unittest', 'discover', '-s', 'scripts/review', '-t', 'scripts/review', '-p', 'test_gemini_review.py', '-v'], { cwd: root, stdio: 'inherit' })
if (r.error || r.status !== 0) process.exit(1)
