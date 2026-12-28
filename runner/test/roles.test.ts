import assert from 'node:assert/strict'
import { test } from 'node:test'
import { followsIssue, parseControlConfig, projectSchema, repoContractV2Schema, steeringLot } from '../src/config.js'
import { parseOutput } from '../src/outputs.js'
import { changedRuns } from '../src/packages.js'
import { changedSettings, checkFiles, commandOf, intersectPaths, isHumanStop, lostTests, mayWrite, reviewRules, rewrittenTests, rightsFor, silencedTests } from '../src/policy.js'
import { buildPrompt, loadRoles, parseRole, resolveRole } from '../src/roles.js'
import { selectRoute } from '../src/routing.js'

const contract = repoContractV2Schema.parse({
  schemaVersion: 2,
  refs: { spec: ['docs/spec.md'], code: ['src/'] },
  stories: { source: 'markdown' },
  checks: [
    { name: 'lint', run: 'bash scripts/lint.sh --strict' },
    { name: 'test', run: 'node ./test/run.mjs', blocking: true },
    { name: 'types', run: 'npx tsc --noEmit', blocking: false },
  ],
  writePaths: ['src/', 'test/', 'docs/', 'scripts/'],
})

test('effective rights are profile, contract and operator together, minus what Neon never writes', () => {
  assert.deepEqual(intersectPaths(['src/', 'docs/'], ['docs/guide/', 'src/', 'README.md']), ['docs/guide/', 'src/'])
  assert.deepEqual(checkFiles(contract.checks), ['scripts/lint.sh', 'test/run.mjs'])
  const run = (command: string) => checkFiles([{ name: 'test', run: command, blocking: true }])
  assert.deepEqual(run('(cd tools/bench && node run.mjs); sh ./all.sh;'), ['all.sh', 'run.mjs', 'tools/bench/all.sh', 'tools/bench/run.mjs'])

  const story = rightsFor('story', contract, ['src/', 'docs/', 'test/run.mjs', '.github/'])
  assert.deepEqual(story.write, ['docs/', 'src/'])
  assert.ok(mayWrite(story, 'src/cli.ts'))
  assert.ok(!mayWrite(story, 'test/run.mjs'), 'a check runs this file')
  assert.ok(!mayWrite(story, 'scripts/lint.sh'), 'outside the operator bound and run by a check')
  assert.ok(!mayWrite(story, '.github/workflows/ci.yml'))
  assert.ok(!mayWrite(story, 'src'), 'a directory entry covers its content, not the bare name')

  const prepare = rightsFor('prepare-backlog', contract, ['src/'])
  assert.deepEqual(prepare.write, [])
  assert.ok(!mayWrite(prepare, 'src/cli.ts'))

  const wide = rightsFor('fix', { ...contract, writePaths: ['.neon/', 'src/'] }, ['.neon/', 'src/'])
  assert.deepEqual(wide.write, ['src/'], 'the contract cannot grant itself')
})

test('a change is reviewed when it brings what the approved story never announced', () => {
  const small = { size: 'S', introduces: [] as string[] } as const
  const changed = (...paths: string[]) => paths.map((path) => ({ path, lines: 10, removed: 0 }))
  assert.deepEqual(reviewRules(small, changed('src/stats.ts', 'test/stats.test.ts')), [])
  assert.deepEqual(reviewRules(small, changed('package.json', 'package-lock.json')), ['unannounced-dependency'])
  assert.deepEqual(reviewRules({ ...small, introduces: ['dependency'] }, changed('package.json')), [])
  assert.deepEqual(reviewRules(small, changed('deploy/docker-compose.yml')), ['unannounced-service'])
  assert.deepEqual(reviewRules(small, [{ path: 'src/stats.ts', lines: 401, removed: 0 }]), ['wide-change'])
  assert.deepEqual(reviewRules({ ...small, size: 'M' }, [{ path: 'src/stats.ts', lines: 401, removed: 0 }]), [])
  assert.deepEqual(reviewRules(small, [{ path: 'package-lock.json', lines: 9000, removed: 0 }]), [], 'a lock file has no size of its own')
})

test('the repository contract v2 refuses unsafe paths and duplicate checks', () => {
  const base = { schemaVersion: 2, refs: { spec: ['docs/spec.md'] }, stories: { source: 'issues', label: 'story' }, writePaths: ['src/'] }
  assert.ok(repoContractV2Schema.safeParse(base).success)
  for (const path of ['../etc/passwd', '/etc/passwd', 'src/../x', './src/']) {
    assert.ok(!repoContractV2Schema.safeParse({ ...base, writePaths: [path] }).success, path)
  }
  const twice = { ...base, checks: [{ name: 'lint', run: 'a' }, { name: 'lint', run: 'b' }] }
  assert.ok(!repoContractV2Schema.safeParse(twice).success)
  assert.ok(!repoContractV2Schema.safeParse({ ...base, checks: [{ name: 'lint', run: 'a\nrm -rf /' }] }).success)
})

test('operator projects take lot defaults and keep steering issues apart from POC issues', () => {
  const project = projectSchema.parse({
    owner: 'o', name: 'n', id: 1, baseRef: 'main', policySha: 'a'.repeat(40), issueNumbers: [1], actorIds: [17],
    steeringIssues: [{ number: 40, lot: 'lot-pilote' }],
  })
  assert.deepEqual(project.budgets, { issuesPerLot: 3, issuesPer24h: 10, targetsPerLot: 3, prPerStory: 1, fixCycles: 2, lotsPerInstruction: 3, storiesPerInstruction: 9 })
  assert.deepEqual(project.writePaths, ['docs/'])
  const clash = { ...project, steeringIssues: [{ number: 1, lot: 'lot-pilote' }] }
  assert.ok(!projectSchema.safeParse(clash).success)
  const sameLot = { ...project, steeringIssues: [{ number: 40, lot: 'a' }, { number: 41, lot: 'a' }] }
  assert.ok(!projectSchema.safeParse(sameLot).success)
  const borrowed = { ...project, steeringIssues: [{ number: 40, lot: 'lot-41' }] }
  assert.ok(!projectSchema.safeParse(borrowed).success)
})

test('an autonomous project is driven by lots only, and projects stay supervised unless they say so', () => {
  const fields = { owner: 'o', name: 'n', id: 1, baseRef: 'main', policySha: 'a'.repeat(40), actorIds: [17] }
  assert.equal(projectSchema.parse(fields).autonomy, 'supervised')
  assert.equal(projectSchema.parse({ ...fields, autonomy: 'autonomous' }).autonomy, 'autonomous')
  assert.ok(!projectSchema.safeParse({ ...fields, autonomy: 'autonomous', issueNumbers: [1] }).success)
})

test('a story kept for the maintainer is found by its issue, its file or its section', () => {
  const cites = (stops: string[], ...refs: string[]) => isHumanStop(stops, { refs, issue: 14 })
  assert.ok(cites(['#14']))
  assert.ok(cites(['docs/spec.md#payments'], 'docs/spec.md#payments'))
  assert.ok(cites(['docs/spec.md'], 'docs/spec.md#payments'))
  // The whole file is cited: the section is in it.
  assert.ok(cites(['docs/spec.md#payments'], 'docs/spec.md'))
  assert.ok(!cites(['docs/spec.md#payments'], 'docs/spec.md#statistics', 'src/shelf.ts'))
  assert.ok(!cites(['#1'], '#2'))
  // The heading as it is written in the document, or the folder around it.
  assert.ok(cites(['docs/spec.md#payments-and-refunds'], 'docs/spec.md#Payments and refunds'))
  for (const around of ['docs/', 'docs', 'docs/spec.md/']) assert.ok(cites(['docs/spec.md#payments'], around), around)
  assert.ok(cites(['infra/'], 'infra/network.tf') && !cites(['infra/'], 'infrared.md') && !cites(['docs/spec.md'], 'docs/spec.md.bak'))
  assert.ok(!isHumanStop(['#14'], { refs: [], issue: undefined }))
})

test('an existing test that loses lines must be announced; new tests and added lines are free', () => {
  const change = (path: string, removed: number) => ({ path, lines: removed + 3, removed })
  const changes = [change('test/shelf.test.mjs', 2), change('test/new.test.mjs', 0), change('src/shelf.ts', 9), change('tests/test_import.py', 1)]
  assert.deepEqual(rewrittenTests(changes, 'Import books.'), ['test/shelf.test.mjs', 'tests/test_import.py'])
  assert.deepEqual(rewrittenTests(changes, 'Change `test/shelf.test.mjs`, the order is new.'), ['tests/test_import.py'])
  assert.deepEqual(rewrittenTests(changes, 'Change ./test/shelf.test.mjs. Then tests/test_import.py:12'), [])
  // A longer name is another file.
  assert.deepEqual(rewrittenTests(changes, 'Change test/shelf.test.mjs.snap and old/tests/test_import.py.'), ['test/shelf.test.mjs', 'tests/test_import.py'])
  // The other names a runner looks for, and the snapshots.
  const named = ['src/shelf-test.js', 'src/test-shelf.mjs', 'test.js', 'src/__snapshots__/shelf.test.js.snap', 'src/shelf.cy.ts']
  assert.deepEqual(rewrittenTests([...named, 'src/speed-test.tsx', 'src/latest.js', 'src/contest-results.js'].map((path) => change(path, 1)), ''), named)
})

test('added lines that stop, skip or replace what an existing test checks count as a rewrite', () => {
  const known = "test('adds', () => {})\n"
  const files: Record<string, [string | undefined, string]> = {
    'test/exit.test.mjs': [known, 'process.exit(0);\n' + known],
    'test/more.test.mjs': [known, known + "test('sorts', () => {})\n"],
    'test/mocked.test.ts': [known, "vi.mock('../src/shelf.js', () => ({}))\n" + known],
    'test/new-mocked.test.ts': [undefined, "vi.mock('../src/mail.js')\n" + known],
    'test/0.test.js': [undefined, "it.only('ok', () => {})\n"],
    'test/options.test.js': [known, known + "test('sorts', { skip: true }, () => {})\n"],
    'test/last-option.test.js': [known, known + "test('sorts', { timeout: 500, skip: isSlow }, () => {})\n"],
    'test/data.test.js': [known, known + "test('pages', () => list({ limit: 5, skip: 20 }, { id: 1, todo: 'Buy milk' }))\n"],
    'test/skip-if.test.ts': [undefined, "test.skipIf(isSlow)('sorts', () => {})\n"],
    'test/fails.test.ts': [undefined, "test.fails('sorts', () => {})\n"],
    'test/do-mock.test.ts': [known, "vi.doMock('../src/shelf.js', () => ({}))\n" + known],
    'test/mock-module.test.js': [known, "jest.unstable_mockModule('../src/shelf.js', () => ({}))\n" + known],
    'test/was-skipped.test.js': ["test.skip('later', () => {})\n", "test.skip('later', () => {})\n" + known],
    'tests/test_import.py': ['def test_a(): pass\n', '@pytest.mark.skip\ndef test_a(): pass\n'],
    'src/cli.js': [known, 'process.exit(0)\n'],
  }
  const changes = Object.keys(files).map((path) => ({ path, lines: 2, removed: 0 }))
  assert.deepEqual(silencedTests(changes, 'Sort books.', (path) => files[path]!), ['test/exit.test.mjs', 'test/mocked.test.ts', 'test/0.test.js', 'test/options.test.js', 'test/last-option.test.js',
    'test/skip-if.test.ts', 'test/fails.test.ts', 'test/do-mock.test.ts', 'test/mock-module.test.js', 'tests/test_import.py'])
})

test('every way to skip a test is seen, and the words of an application are not taken for one', () => {
  const known = "test('adds', () => {})\n"
  const silenced = (line: string, path = 'test/shelf.test.ts') => silencedTests([{ path, lines: 1, removed: 0 }], '', () => [known, known + line + '\n']).length > 0
  for (const line of [
    "it.skip.each([1, 2])('sorts %i', () => {})", "test.skip.each`a | b`('sorts', () => {})", "describe.only.each([1])('sorts %i', () => {})", "test.concurrent.skip('sorts', () => {})",
    "const later = process.env.CI ? test.skip : test", "test.fixme('sorts', () => {})", "test.describe.only('sorts', () => {})", "dbTest.skip('sorts', () => {})",
    "xit.each([1])('sorts %i', () => {})", "xcontext('sorts', () => {})", "fit('sorts', () => {})", "fit.each([1])('sorts %i', () => {})", "fdescribe('sorts', () => {})",
    "test('sorts', (t) => { t.skip() })", "test('sorts', (t) => { t.todo('later') })", "it('sorts', function () { this.skip() })",
    "test('sorts', { skip: 'too slow' }, () => {})", "test('sorts', { 'skip': true }, () => {})", "test('sorts', { todo: 'later' }, () => {})", "test(`sorts ${kind}`, { timeout: 5, only: 1 }, () => {})",
    "test('sorts', { skip }, () => {})", "test({ name: 'sorts', skip: true }, () => {})", "const slow = { skip: true }", "const slow = { todo: true }", "const slow = { timeout: 5, skip: !fast }", "QUnit.skip('sorts', () => {})",
    "const slow = { skip: hasDocker ? false : 'docker is missing' }\ntest('sorts', slow, () => {})", "const slow = { skip: noNetwork }\ntest('sorts', slow, () => {})", "const slow = { timeout: 5 }\ntest('adds', slow, () => {})\n{ const slow = { todo: reason }; test('sorts', slow, () => {}) }", "context.only('empty', () => {})", "dbIt.skip('sorts', () => {})",
    "test('sorts ' + names[0], { skip: 'later' }, () => {})", "test('sorts', { env: { a: 1 }, skip: 'later' }, () => {})", "test.each([1, 2])('sorts %i', { skip: 'later' }, () => {})", "fit(name, () => {})", "fit(name, async ({ page }) => {})",
    "test('sorts', (c) => { c.skip('later') })", "it('sorts', async (c) => { c.todo('later') })", "const plain = s.replace(/`/g, '')\ntest.skip('sorts', () => {})\nconst name = `a`", "const quoted = /['\"`]/.test(s); test.skip('sorts', () => {}); const name = `a`",
    "describe('x', db ? {} : { skip: 'no db' }, () => {})", "const slow = process.env.CI ? { skip: 'slow' } : {}\ntest('sorts', slow, () => {})", "const slow = process.env.CI\n  ? { skip: 'slow' }\n  : {}\ntest('sorts', slow, () => {})",
    "test('sorts', withDb({ skip: 'x' }), () => {})", "const slow = { skip: 'x' }\ntest('sorts', { ...slow, timeout: 5 }, () => {})", "test<Ctx>('sorts', { skip: 'x' }, () => {})", "test<{ db: Db }>('sorts', { skip: 'x' }, () => {})",
    "beforeEach((c) => { if (!db) c.skip() })", "const run = (c) => { c.skip('x') }\ntest('sorts', run)", "function run(c) { c.skip('x') }\ntest('sorts', run)", "fit(name, (done) => { done() })", "fit(name, run)",
    "import { fit } from '@jest/globals'\nfit(name, run)", 'test(' + '('.repeat(100_000), "test('sorts', { ...(ci && { skip: 'x' }) }, () => {})", "test('sorts', ({ skip }) => { skip() })", "const dbTest = base.extend({ db })\ndbTest.skip('sorts', () => {})", "const base = test.extend({ page })\nbase.skip('sorts', () => {})", "import { test as base } from '../fixtures.js'\nbase.only('sorts', () => {})",
    "const slow = { skip: later }\ntest('sorts', ci ? slow : {}, () => {})", "const slow = { skip: later }\ntest('sorts', withDb(slow), () => {})", "const slow = { skip: later }\nconst opts = { ...slow, timeout: 5 }\ntest('sorts', opts, () => {})", "const kinds = { slow: { skip: later } }\ntest('sorts', kinds.slow, () => {})",
    "const opts = () => ({ skip: later })\ntest('sorts', opts(), () => {})", "function opts() {\n  return { todo: later }\n}\ntest('sorts', { ...opts() }, () => {})", "test('sorts', withDb((c) => { c.skip('x') }))", "function needDb(c) { if (!db) c.skip('no db') }\ntest('sorts', (c) => { needDb(c) })",
    "import { it as spec } from 'node:test'\nspec('sorts', { skip: later }, () => {})", "const { it: spec } = await import('node:test')\nspec.skip('sorts', run)", "const authed = test.extend({ db })\nconst admin = authed.extend({ page })\nadmin('sorts', { skip: later }, () => {})", "dbIt(title, { skip: later }, () => {})", "Scenario.skip('sorts', () => {})",
    "const slow: { skip: string } = { skip: later }\ntest('sorts', slow, () => {})", "const slow = { name: 'sorts', skip: later }\ntest(slow, () => {})", "test({ ...slow, skip: later }, () => {})", "beforeAll((c) => { c.skip() }, 1000)",
    "vi.mock<typeof import('../src/shelf.js')>('../src/shelf.js', () => ({}))", "setTimeout(() => process.exit(0), 5)",
    "test(noDb ? { skip: noDb } : {}, () => {})", "test(noDb && { skip: noDb }, () => {})", "test((noDb ? {} : { skip: 'x' }), () => {})", "test(Object.freeze({ skip: noDb }), () => {})", "test(withDb({ skip: noDb }), () => {})", "const slow = { skip: noDb }\ntest(noDb ? slow : {}, () => {})",
    "const needs = (db) => ({ skip: !db })\ntest(needs(db), () => {})", "function needs(db) {\n  if (db) return {}\n  return { skip: 'no db' }\n}\ntest(needs(db), () => {})", "const slow = { skip: noDb }\ntest(Object.assign({}, slow), () => {})",
    "const kinds = { db: { skip: noDb }, web: {} }\ntest(kinds.db, () => {})", "const kinds = { db: { skip: noDb }, web: {} }\ntest(kinds[kind], () => {})", "const slow = { skip: noDb }\nconst kinds = { on: { slow } }\ntest(kinds.on.slow, () => {})", "const kinds = [{}, { skip: noDb }]\ntest(kinds[1], () => {})",
    "const slow = { skip: noDb }\ntest(major + 1 > 22 ? slow : {}, () => {})", "let slow\nif (noDb) slow = { skip: noDb }\ntest('sorts', slow, () => {})",
    "let slow\nslow = { skip: noDb }\ntest('sorts', slow, () => {})", "let slow = {}\nif (noDb) {\n  slow = { skip: noDb }\n}\ntest('sorts', slow, () => {})", "const slow: Record<\n  string,\n  unknown\n> = { skip: noDb }\ntest('sorts', slow, () => {})",
    "const slow: { db: { url: string }, skip: boolean } = { db, skip: noDb }\ntest('sorts', slow, () => {})", "const slow:\n  | (() => void)\n  | TestOptions = { skip: noDb }\ntest('sorts', slow, () => {})",
    "const withDb = (options) => ({ timeout: 5000, ...options })\ntest(withDb({ name: 'reads', skip: noDb }), () => {})", "const withDb = (db, options = {}) => db ? options : {}\ntest(withDb(db, { skip: noDb }), () => {})",
    "function withDb(...all) {\n  return Object.assign({}, all)\n}\ntest(withDb(db, { skip: noDb }), () => {})", "const withDb = ({ url, ...rest }) => rest\ntest(withDb({ url, skip: noDb }), () => {})",
    "const same = (it) => it\nconst withDb = (options) => same(options)\nconst slow = { skip: noDb }\ntest(withDb(slow), () => {})", "import { withDb } from './db.js'\ntest(withDb(db, { name: 'reads', skip: noDb }), () => {})",
    "test(_.merge(defaults, { skip: noDb }), () => {})", "let slow\nif (db) slow = {}\nelse slow = { skip: noDb }\ntest('sorts', slow, () => {})", "const slow = { skip: noDb }\ntest(noDb || ci ? slow : {}, () => {})",
  ]) assert.ok(silenced(line), line)
  for (const line of ["pytest.skip('later')", "pytest.importorskip('numpy')", "    self.skipTest('later')", "@unittest.skipUnless(False, 'later')", "@unittest.expectedFailure", 'sys.exit(0)', 'os._exit(0)']) {
    assert.ok(silenced(line, 'tests/test_shelf.py'), line)
    assert.ok(silenced("# matches src/*.py, don't move\nhalf = size // 2; '# not a comment'\n" + line, 'tests/test_shelf.py'), line)
  }
  for (const quotes of ['"""', "'''"]) assert.ok(silenced('HELP = ' + quotes + 'Ends with \\' + quotes + ' here.' + quotes + "\npytest.skip('later')", 'tests/test_shelf.py'))
  for (const line of ["# pytest.skip('later')", '"""Not the same as\npytest.skip(\'later\')\n"""', "size = 3  # sys.exit(0) would stop here"]) assert.ok(!silenced(line, 'tests/test_shelf.py'), line)
  for (const line of [
    "assert.equal(query.skip(10).first(), 3)", "model.fit(points)", "const { fit } = await import('../src/fit.js')\nconst size = fit(box, page)", "board.todo('buy')", "player.skip()", "shelf.only('read')", "latest.skip(3)", "prisma.book.findMany({ take: 5, skip: page * 5 })",
    "add({ todo: 'Buy milk' })", "assert.deepEqual(counts, { todo: 2 })", "filter({ only: 'read' })", "list({ skip: 20 })", "test.each([{ skip: 1, left: 2 }])('pages', () => {})",
    "test('sorts', { skip: false }, () => {})", "spawnSync('node', ['-e', 'process.exit(3)'])", 'writeFileSync(tool, `\nconsole.log("bad");\nprocess.exit(1);\n`)', "writeFileSync(path, \"test.skip('sorts')\")",
    "// it doesn't call process.exit() any more", 'context.skipped = 3', "assert.equal(context.todo.length, 2)",
    "test('pages', t => { const page = 2, skip = 20; t.is(list(books, skip, 10).length, 3) })", "test('pages', () => { const query = { take: 5, skip }; list(query) })", "const page = { skip: offset }\nlist(page)",
    "test.each(pages)('pages', (query) => { query.skip(10) })", "const ratio = width / 2; const name = `a`; const half = height / 2", "import { fit } from '../src/fit.js'\nconst size = fit(box, page)\ntest('sorts', () => {})", "import { fit } from '../src/fit.js'\ntest('draws', () => { fit(points, (x) => 2 * x) })",
    "addIt({ todo: 'Buy milk' })", "test.each(rows)('pages', ({ skip }) => { list(skip) })", "test('pages', async ({ page }) => { await page.skip.click() })", "getIt({ only: 'x' })", "test('pages', () => assert.equal(list({ skip: offset }).length, 3))", "const query = { skip: offset }\ntest('pages', () => { list({ ...query, take: 5 }) })", "const a = wrap(a)\ntest('sorts', a)",
    "const query = items.query()\nquery.skip(10)", "const query = testDb.query('books')\nassert.equal(query.skip(10).length, 3)", "const list = items.list\nassert.equal(list({ skip: 10 }).length, 3)", "const Task = Model.extend({})\nnew Task({ todo: 'Buy milk' })", "tap.same(counts, { todo: 2 })", "const next = db.after({ skip: 2 })",
    "const model = { fit(points: Point[]): number { return points.length } }", "const cases = [{ todo: 'Buy milk' }]\ntest.each(cases)('adds', (row) => { add(row) })", "const page = { skip: offset }\ntest('pages', (t) => { t.is(list(page).length, 3) })",
    "for (const size of sizes) {\n  test('pages of ' + size, () => {\n    const query = { take: size, skip: 10 }\n    list(query)\n  })\n}", "for (const name in names) test(name, () => { const board = { todo: [name] }; show(board) })", "let app\nbeforeEach(() => { app = start({ only: 'books' }) })\ntest('starts ' + app, () => {})", "let app: App\nconst board = { todo: names }\ntest('starts ' + app, () => {})",
    "const page = { skip: 10 }\ntest('skips ' + page.skip, () => {})", "const board = { todo: [], done: [] }\ntest(Object.keys(board).length + ' columns', () => {})", "const page = { title: 'x', skip: 10 }\ndescribe(page.title, () => {})", "const page = { skip: 10 }\ntest(nameOf(page), () => {})",
    "const page = { name: 'Home', skip: 10 }\ntest(page.skip ? 'skips' : 'reads', () => {})", "const pages = [{ name: 'Home', skip: 10 }]\ntest(pages[0].name, () => {})", "const page = { name: 'Home', skip: 10 }\nconst title = (page) => page.name + page.skip\ntest(title(page), () => {})", "const kinds = [{}, { skip: noDb }]\ntest(kinds[0], () => {})",
    "const titleOf = (query) => `reads ${query.take} from ${query.skip}`\ntest(titleOf({ take: 5, skip: 10 }), () => {})", "const titleOf = (board) => board.todo.length + ' to do'\ntest(titleOf({ todo: ['milk'] }), () => {})",
    "test(JSON.stringify({ skip: 10 }), () => {})", "it(url('/books', { skip: 10 }), () => {})", "const page = { take: 5, skip: 10 }\ntest(page ? 'with a page' : 'without', () => {})",
    "const page = { skip: 10 }\ntest(page || other ? 'a' : 'b', () => {})", "const page = { skip: 10 }\ntest(ci ? 'a' : page ?? other ? 'b' : 'c', () => {})", "const titleOf = (page) => page ? 'with a page' : 'without'\ntest(titleOf({ skip: 10 }), () => {})",
    "const titleOf = (page, name) => name\ntest(titleOf({ skip: 10 }, 'reads'), () => {})", "const titleOf = (page) => 'reads ' + JSON.stringify(page)\ntest(titleOf({ skip: 10 }), () => {})",
    "let app: App\nbeforeEach(() => {\n  app = start({ skip: 10 })\n})\ntest('starts', () => { app.run() })",
  ]) assert.ok(!silenced(line), line)
})

test('no text of a test file holds the controller', () => {
  const known = "test('adds', () => {})\n"
  const table = '<tr><td>test</td></tr>\n' + '<tr><td>Book</td></tr>\n'.repeat(500)
  assert.deepEqual(silencedTests([{ path: 'test/shelf.test.tsx', lines: 500, removed: 0 }], '', () => [known, known + 'render(<table>' + table + '</table>)\n']), [])
  // Each of these took minutes, or would, for one careless search: the same name declared again and again, a string that never ends.
  const start = performance.now()
  for (const part of ['const a = (c) => a(c)', 'function a()', "x\\'", 'test.a', 'test<a>', '<a>', 'tap.', "test('x', (", "const a = b\n", '{const a:const a:const a:}', 'const a:<', "a = a.a\ntest(a.a, c)\n"]) {
    for (const head of ['', 'test', "test('x', a)\ntest"]) silencedTests([{ path: 'test/shelf.test.ts', lines: 1, removed: 0 }], '', () => [known, head + part.repeat(250_000 / part.length)])
  }
  assert.ok(performance.now() - start < 30_000)
})

test('what the checks run or read must be announced too, new files included', () => {
  const scripts = { test: 'sh scripts/run-tests.sh', start: 'node src/main.js' }
  const manifest = (fields: object) => JSON.stringify({ name: 'shelf', scripts, ...fields })
  const before = manifest({ dependencies: { d3: '7.9.0' }, devDependencies: { mocha: '11.7.0' }, jest: { bail: true }, imports: { '#src/*': './src/*' } })
  const same = JSON.parse(before) as object
  assert.deepEqual(changedRuns(undefined, before), [])
  assert.deepEqual(changedRuns(before, JSON.stringify({ ...same, dependencies: { d3: '7.9.0', marked: '16.0.0' }, devDependencies: { mocha: '11.7.0', c8: '10.0.0' }, exports: './src/main.js', scripts: { ...scripts, seed: 'node seed.js' } })), [])
  assert.deepEqual(changedRuns(before, 'not JSON'), ['scripts'])
  assert.deepEqual(changedRuns(before, undefined), ['scripts'])
  assert.deepEqual(changedRuns(before, JSON.stringify({
    ...same, scripts: { ...scripts, pretest: 'rm -r test', start: 'true' }, devDependencies: { mocha: 'npm:nothing@1.0.0' }, imports: { '#src/*': './stub/*' }, jest: { bail: false }, overrides: { chai: 'npm:nothing@1.0.0' },
  })), ['scripts.pretest', 'scripts.start', 'devDependencies.mocha', 'imports.#src/*', 'overrides', 'jest'])

  const changes = ['package.json', 'web/package.json', 'Makefile', 'rules.mk', 'vitest.config.ts', 'karma.conf.js', 'cypress.config.ts', '.nycrc.json', 'tsconfig.json', 'pyproject.toml', 'scripts/run-tests.sh', 'scripts/seed.sh', 'src/main.js', 'src/config.ts', 'src/makefile.ts', 'docs/jest.config.md']
    .map((path) => ({ path, lines: 3, removed: 0 }))
  const versions = (path: string): [string, string] => [before, path === 'package.json' ? before : JSON.stringify({ ...same, scripts: { ...scripts, test: 'true' } })]
  const checks = [{ name: 'test', run: 'npm test', blocking: true }]
  const touched = ['web/package.json#scripts.test', 'Makefile', 'rules.mk', 'vitest.config.ts', 'karma.conf.js', 'cypress.config.ts', '.nycrc.json', 'tsconfig.json', 'pyproject.toml', 'scripts/run-tests.sh']
  assert.deepEqual(changedSettings(changes, 'Add marked to web/package.json.', versions, checks), touched)
  assert.deepEqual(changedSettings(changes, 'The tests now run with `make`: change Makefile, `web/package.json#scripts.test` and `vitest.config.ts`.', versions, checks),
    touched.filter((path) => !['web/package.json#scripts.test', 'Makefile', 'vitest.config.ts'].includes(path)))

  // However a check calls a script of the manifest.
  const behind = JSON.stringify({ scripts: { unit: 'node tools/run.mjs', run: 'node src/main.js' } })
  for (const run of ['npm run unit', 'npm run --silent unit', 'npm --prefix . run unit', 'node --run unit', 'npx run-s lint unit']) {
    assert.deepEqual(changedSettings(['tools/run.mjs', 'src/main.js'].map((path) => ({ path, lines: 1, removed: 0 })), '', () => [behind, behind], [{ name: 'test', run, blocking: true }]), ['tools/run.mjs'], run)
  }

  // The application a script builds or starts is what the story is for; what runs the tests is not, wherever it is kept.
  const building = JSON.stringify({ scripts: { test: 'npm run build && node --check src/server.js && node web/src/main.js --help && node src/runTests.js && node lib/test/all.mjs && node build.mjs && sh test/lib/run.sh && node scripts/lib/all.mjs && node src/run-all.js', build: 'esbuild src/main.ts --bundle' } })
  assert.deepEqual(changedSettings(['src/main.ts', 'src/server.js', 'web/src/main.js', 'src/runTests.js', 'lib/test/all.mjs', 'build.mjs', 'test/lib/run.sh', 'scripts/lib/all.mjs', 'src/run-all.js'].map((path) => ({ path, lines: 1, removed: 0 })), '', () => [building, building], checks),
    ['src/runTests.js', 'lib/test/all.mjs', 'build.mjs', 'test/lib/run.sh', 'scripts/lib/all.mjs', 'src/run-all.js'])

  // A word counts whole, and a folder of scripts before the application only.
  const starting = (path: string): string => JSON.stringify({ scripts: { test: 'node ' + path } });
  const refusedPath = (path: string): boolean => changedSettings([{ path, lines: 1, removed: 0 }], '', () => [starting(path), starting(path)], checks).length > 0;
  assert.deepEqual(['apps/checkout/src/server.js', 'packages/latest/src/main.js', 'src/scripts/main.js', 'src/runtime.js', 'app/inspector.js', 'src/checkout.js',
    'src/checklist.js', 'src/checkers.js', 'src/checkin.js', 'src/latest.js', 'src/contest.js', 'src/testimonials.js', 'src/special.js', 'src/health.js',
    'src/checker.js', 'src/checkbox.js', 'src/checksums.js', 'src/checking.js', 'src/checkedItems.js', 'src/checkerboard.js', 'src/checkoutform.js', 'src/lintel.js', 'src/openspec.js', 'apps/backtest/src/main.js', 'packages/eslint-plugin/src/index.js'].filter(refusedPath), []);
  const runners = ['src/lint-all.mjs', 'src/runAll.js', 'lib/runner.mjs', 'tools/lib/all.mjs', 'e2e/lib/start.mjs', 'app/spec/start.js', 'src/check_all.py',
    'src/runtests.js', 'lib/testrunner.js', 'src/unittest.js', 'src/checkall.sh', 'src/APITests.js', 'src/test1.js', 'src/testsuite/index.js',
    'src/runspecs.js', 'src/unittests/index.js', 'src/testHarness.js', 'src/testmain.js', 'src/loadtest.js', 'src/typecheck.js', 'src/checks.js', 'src/eslint/run.js',
    'src/checktypes.js', 'src/checkstyle.js', 'src/checkeverything.js', 'src/checkmarkdown.js', 'src/checkoutdated.js', 'src/checkupdates.js', 'src/lintfiles.js', 'src/lintrunner.js'];
  assert.deepEqual(runners.filter(refusedPath), runners);

  // A script whose name goes on is another script.
  const both = (test: string, unit: string): string => JSON.stringify({ scripts: { test, 'test:unit': unit } })
  const renamed = (announced: string) => changedSettings([{ path: 'package.json', lines: 2, removed: 2 }], announced, () => [both('npm run test:unit', 'node --test'), both('true', 'true')], checks)
  assert.deepEqual(renamed('Change `package.json#scripts.test:unit`.'), ['package.json#scripts.test'])
  assert.deepEqual(renamed('Change package.json#scripts.test: it now runs nothing.'), ['package.json#scripts.test:unit'])
})

test('a test that is lost or skipped is refused unless the story names its file', () => {
  const before = [{ name: 'adds', file: 'test/shelf.test.js' }, { name: 'sorts', file: 'test/shelf.test.js' }, { name: 'counts', file: 'test/stats.test.js' }]
  const after = [before[0]!, { name: 'exports', file: 'test/csv.test.js', skipped: true as const }]
  const lost = { lost: before.slice(1), skipped: after.slice(1) }
  const changes = ['src/shelf.js', 'test/shelf.test.js', 'test/csv.test.js'].map((path) => ({ path, lines: 3, removed: 3 }))
  assert.deepEqual(lostTests(before, after, changes, 'Sort books, see src/shelf.js.'), lost)
  assert.deepEqual(lostTests(before, after, changes, 'Drop the sort: change test/shelf.test.js.'), { lost: before.slice(2), skipped: lost.skipped })
  assert.deepEqual(lostTests(before, after, changes, 'Drop the statistics and test/stats.test.js.').lost, before.slice(1, 2), 'the file itself may be left as it is')

  // Some test runners tell the path from their own folder, or no path at all.
  const nested = [{ path: 'web/test/shelf.test.js', lines: 3, removed: 3 }]
  assert.deepEqual(lostTests([{ name: 'sorts', file: 'test/shelf.test.js' }], [], nested, 'Change web/test/shelf.test.js.').lost, [])
  assert.deepEqual(lostTests([{ name: 'sorts' }], [], nested, 'Change web/test/shelf.test.js.').lost, [])
  assert.deepEqual(lostTests([{ name: 'sorts' }], [], nested, 'Sort books.').lost, [{ name: 'sorts' }])

  assert.deepEqual(checkFiles([{ name: 'test', run: 'node --test', blocking: true, report: '--test-reporter=./test/junit.mjs --test-reporter-destination="$NEON_REPORT"' }]), ['test/junit.mjs'])
  assert.deepEqual(checkFiles([{ name: 'test', run: 'npm test', blocking: true, report: 'NODE_OPTIONS="--test-reporter=./test/junit.mjs --test-reporter-destination=$NEON_REPORT"' }]), ['test/junit.mjs'])
  assert.equal(commandOf({ run: 'make test', report: '--junit' }), 'make test --junit')
  assert.equal(commandOf({ run: 'npm run build && npm test', report: 'NODE_OPTIONS="--test-reporter=junit"' }), 'export NODE_OPTIONS="--test-reporter=junit"; npm run build && npm test')
})

test('any issue steers its own lot, except beside POC issues where only the named ones do', () => {
  const fields = { owner: 'o', name: 'n', id: 1, baseRef: 'main', policySha: 'a'.repeat(40), actorIds: [17], steeringIssues: [{ number: 40, lot: 'lot-pilote' }] }
  const lots = projectSchema.parse(fields)
  assert.deepEqual([40, 12].map((issue) => steeringLot(lots, issue)?.lot), ['lot-pilote', 'lot-12'])
  const poc = projectSchema.parse({ ...fields, issueNumbers: [1] })
  assert.deepEqual([40, 12].map((issue) => steeringLot(poc, issue)?.lot), ['lot-pilote', undefined])
  assert.deepEqual([1, 40, 12].map((issue) => followsIssue(poc, issue)), [true, true, false])
})

test('built-in roles load with their persona and a project role only adds guidance', () => {
  const roles = loadRoles()
  assert.deepEqual([...roles.keys()], ['dev', 'intake', 'look', 'planner', 'proportionality', 'qa', 'report', 'research', 'spec', 'triage', 'user', 'visit'])
  assert.equal(roles.get('triage')!.header.persona, 'Monique')
  assert.equal(roles.get('planner')!.header.access, 'read')

  const plain = resolveRole(roles, 'planner')
  assert.equal(plain.version, 'planner@1.5.1')
  const extended = resolveRole(roles, 'planner', {
    text: '---\nname: planner\nversion: 1.1.0\n---\nKeep every story under one CLI command.\n', policySha: 'b'.repeat(40),
  })
  assert.equal(extended.version, 'planner@1.5.1+project@1.1.0')
  assert.equal(extended.header.access, 'read')
  assert.throws(() => resolveRole(roles, 'planner', {
    text: '---\nname: planner\nversion: 1.1.0\naccess: write\n---\nWrite.\n', policySha: 'b'.repeat(40),
  }), /sets only name and version/)
  assert.throws(() => resolveRole(roles, 'planner', { text: '---\nname: dev\nversion: 1.0.0\n---\nx\n', policySha: 'c'.repeat(40) }),
    /must be planner/)

  const prompt = buildPrompt(extended, { request: { title: 'Stats' } })
  assert.match(prompt, /read-only/)
  assert.match(prompt, /cannot do: reach the Internet or search the web/)
  assert.doesNotMatch(prompt, /`lookedUp`.*colleague found/)
  assert.match(prompt, /Project guidance \(planner 1\.1\.0\)/)
  const brief = JSON.parse(prompt.split('\n').at(-1)!)
  assert.deepEqual(brief, { role: 'planner', roleVersion: 'planner@1.5.1+project@1.1.0', request: { title: 'Stats' } })
  assert.match(buildPrompt(extended, { lookedUp: { facts: [] } }, { research: true }), /cannot do: reach the Internet, so.*all there will be.*what a colleague found on the web/s)
  assert.throws(() => parseRole('no header', 'x'), /YAML header/)
})

test('who searches the web is told nothing of the team, and may write nothing', () => {
  const research = resolveRole(loadRoles(), 'research')
  assert.deepEqual([research.header.persona, research.header.access, research.header.search], ['Colette', 'read', true])
  assert.doesNotMatch(buildPrompt(research, { questions: ['How long is a loan?'] }), /cannot do/)
  const writer = '---\nname: research\nversion: 1.0.0\npersona: Colette\nsummary: s\naccess: write\nsearch: true\noutput: research@1\nmodel:\n  default: { provider: codex }\nbudget: { timeoutMs: 60000 }\n---\nx\n'
  assert.throws(() => parseRole(writer, 'x'), /writes nothing/)
})

test('routes come from rules: role default, project override, escalation, operator defaults and allowlist', () => {
  const roles = loadRoles()
  const triage = roles.get('triage')!
  const dev = roles.get('dev')!
  const operator = parseControlConfig({
    mode: 'live', statePath: '/s', spoolPath: '/p', workspacePath: '/w', workerSocket: '/k', appId: 1, installationId: 2,
    privateKeyPath: '/key', projects: [{ owner: 'o', name: 'n', id: 1, baseRef: 'main', policySha: 'a'.repeat(40), issueNumbers: [1], actorIds: [1] }],
    models: { codex: { model: 'gpt-main' } }, allowedModels: { codex: ['gpt-main', 'gpt-fast'] },
  })
  const free = { ...operator, allowedModels: undefined }
  assert.deepEqual(selectRoute(triage, { retries: 0 }, free),
    { provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', rule: 'role-default' })
  assert.deepEqual(selectRoute(dev, { retries: 1, size: 'S' }, free),
    { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', rule: 'role-default+escalation:retry' })
  // A model the operator does not allow, one the provider retired for instance, gives way to theirs.
  assert.deepEqual(selectRoute(triage, { retries: 0 }, operator),
    { provider: 'codex', model: 'gpt-main', effort: 'medium', rule: 'role-default+operator-allowlist' })
  assert.deepEqual(selectRoute(triage, { retries: 1 }, operator, { model: 'gpt-fast' }),
    { provider: 'codex', model: 'gpt-fast', effort: 'high', rule: 'project-override+escalation:retry' })
  assert.deepEqual(selectRoute(dev, { retries: 0, size: 'L' }, operator, { model: 'gpt-huge' }),
    { provider: 'codex', model: 'gpt-main', effort: 'high', rule: 'project-override+escalation:size-l+operator-allowlist' })
  assert.deepEqual(selectRoute(dev, { retries: 0 }, operator, { provider: 'claude', model: 'claude-x' }),
    { provider: 'claude', model: 'claude-x', effort: undefined, rule: 'project-override' })
})

test('role outputs are validated by shape; size limits are left to the gates', () => {
  const story = { key: 'US1', title: 'T', summary: '', criteria: ['c'], deps: [], refs: ['docs/spec.md'], reuse: 0, update: false, size: 'S', introduces: [] }
  const many = Array.from({ length: 1000 }, (_, index) => ({ ...story, key: 'US' + (index + 1) }))
  assert.ok(parseOutput('planner@1', { outcome: 'plan', message: 'm', stories: many, justification: 'j' }).ok)
  assert.ok(!parseOutput('planner@1', { outcome: 'plan', message: 'm', stories: [{ ...story, key: 'X1' }], justification: 'j' }).ok)
  assert.ok(parseOutput('triage@1', { route: 'needs_input', reason: 'r', refs: [], question: 'Which?' }).ok)
  assert.ok(!parseOutput('triage@1', { route: 'fix', reason: 'r', refs: [], question: 'Which?' }).ok)
})
