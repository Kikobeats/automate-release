'use strict'

const { default: test } = require('ava')
const { execFile } = require('child_process')
const { promisify } = require('util')
const path = require('path')
const fs = require('fs')
const os = require('os')

const pkg = require('../package.json')

const exec = promisify(execFile)
const ROOT = path.join(__dirname, '..')
const CALLS = '.git/calls'
const SANDBOX_PREFIX_WITH_SPACE = 'automate release-'

const workflow = fs.readFileSync(
  path.join(ROOT, '.github/workflows/main.yml'),
  'utf8'
)

const jobOf = name =>
  workflow.split(/\n {2}(?=\S+:\n)/).find(block => block.startsWith(`${name}:`))

const conditionOf = job => {
  const [, block, inline] = jobOf(job).match(
    /\n {4}if: (?:\|\n((?: {6}.*\n)+)|"(.*)")/
  )
  return (block || inline).trim()
}

const scriptOf = (job, step) => {
  const [, block, inline] = jobOf(job).match(
    new RegExp(
      `- name: ${step}\\n(?:(?! {6}- ).*\\n)*? {8}run: (?:\\|\\n((?: {10}.*(?:\\n|$))+)|(.*))`
    )
  )
  return block || inline
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1'
}

const withoutGitVariables = env =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_'))
  )

const run = (cwd, file, args, env) =>
  exec(file, args, {
    cwd,
    env: { ...withoutGitVariables(process.env), ...GIT_ENV, ...env }
  })

const git = async (cwd, ...args) => (await run(cwd, 'git', args)).stdout.trim()

const commit = (cwd, message) =>
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message)

const tmpdir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX_WITH_SPACE))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const runsFor = (job, message) => {
  const expression = conditionOf(job)
    .replace(/^\$\{\{|\}\}$/g, '')
    .replace(/'[^']*'/g, literal => literal.toLowerCase())
    .replace(/github\.event\.head_commit\.message/g, 'message')
    .replace(/!=/g, '!==')
  return new Function( // eslint-disable-line no-new-func
    'message',
    'startsWith',
    `return ${expression}`
  )(message.toLowerCase(), (value, prefix) => value.startsWith(prefix))
}

const stub = (dir, name, body) =>
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, {
    mode: 0o755
  })

const cloneThenMoveMaster = async t => {
  const dir = tmpdir(t)
  const [origin, clone, other] = ['origin', 'clone', 'other'].map(name =>
    path.join(dir, name)
  )

  await git(dir, 'init', '-q', '--bare', '-b', 'master', origin)
  await git(dir, 'clone', '-q', origin, clone)
  fs.writeFileSync(path.join(clone, 'package.json'), '{}')
  await git(clone, 'add', 'package.json')
  await commit(clone, 'feat: guard')
  await git(clone, 'push', '-q', 'origin', 'HEAD:master')
  await git(dir, 'clone', '-q', origin, other)
  await commit(other, 'fix: meanwhile')
  await git(other, 'push', '-q', 'origin', 'HEAD:master')
  return { origin, clone }
}

const RELEASE = ['pnpm release', 'tree feat: guard', 'stale dist']

const releaseStep = async (
  t,
  {
    releases = ['1.2.3'],
    published = true,
    lookupError = 'E404',
    announced = true,
    creation = 0,
    sideTags = [],
    ciPublish = 0,
    pnpmPublish = 0,
    tagTests = 0,
    tags = [],
    unknownCommit = false
  } = {}
) => {
  const dir = tmpdir(t)
  const calls = path.join(dir, CALLS)
  const record = name => `echo "${name} $*" >> ${CALLS}`
  await git(dir, 'init', '-q')
  await commit(dir, 'feat: guard')
  const sha = await git(dir, 'rev-parse', 'HEAD')

  for (const tag of tags) await git(dir, 'tag', tag)
  const branch = await git(dir, 'branch', '--show-current')
  for (const tag of sideTags) {
    await git(dir, 'switch', '-q', '-c', `side-${tag}`, sha)
    await commit(dir, 'chore: maintenance')
    await git(dir, 'tag', tag)
    await git(dir, 'switch', '-q', branch)
  }

  for (const version of releases) {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'pkg', version })
    )
    await git(dir, 'add', 'package.json')
    await commit(dir, `chore(release): ${version}`)
    await git(dir, 'tag', '-a', `v${version}`, '-m', `v${version}`)
  }

  fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'dist\n')
  fs.writeFileSync(path.join(dir, 'dist'), 'built from master')

  stub(
    dir,
    'npm',
    `${record('npm')}\n${
      published
        ? `echo '${JSON.stringify('1.2.3')}'`
        : `echo '${JSON.stringify(
          { error: { code: lookupError } },
          null,
          2
        )}'; exit 1`
    }`
  )
  stub(
    dir,
    'gh',
    `${record('gh')}
case $2 in view) exit ${announced ? 0 : 1} ;; create) exit ${creation} ;; esac`
  )
  stub(
    dir,
    'pnpm',
    `${record('pnpm')}
git log -1 --format='tree %s' >> ${CALLS}
[ ! -e dist ] || echo "stale dist" >> ${CALLS}
[ -n "$GH_TOKEN$NPM_TOKEN" ] || echo "without tokens" >> ${CALLS}
case $1 in
  exec) echo "dist-tag $npm_config_tag" >> ${CALLS}; exit ${ciPublish} ;;
  publish) exit ${pnpmPublish} ;;
  test) exit ${tagTests} ;;
esac`
  )

  const readCalls = () => fs.readFileSync(calls, 'utf8').trim().split('\n')
  try {
    await run(dir, 'bash', ['-e', '-c', scriptOf('release', 'Release')], {
      GITHUB_SHA: unknownCommit ? '0'.repeat(40) : sha,
      GH_TOKEN: 'secret',
      NPM_TOKEN: 'secret',
      npm_config_tag: '',
      PATH: `${dir}:${process.env.PATH}`
    })
  } catch (error) {
    if (fs.existsSync(calls)) error.calls = readCalls()
    throw error
  }
  return readCalls()
}

for (const message of [
  'chore(release): 1.2.3',
  'docs: typo',
  'docs(readme): typo',
  'Docs: typo',
  'ci: cache',
  'ci(deps): bump checkout'
]) {
  test(`'${message}' does not release`, t => {
    t.false(runsFor('release', message))
  })
}

for (const message of [
  'feat: guard',
  'fix(lookup): family',
  'build(deps): bump got',
  'chore: tweaks'
]) {
  test(`'${message}' releases`, t => {
    t.true(runsFor('release', message))
    t.true(runsFor('contributors', message))
  })
}

test('the contributors commit does not loop', t => {
  t.false(runsFor('contributors', 'build: contributors'))
  t.regex(jobOf('release'), /\n {4}needs: \[contributors\]\n/)
})

test('every job checks out the full history of the latest master', t => {
  for (const job of ['contributors', 'release']) {
    t.regex(
      jobOf(job),
      /- name: Checkout\n.*\n {8}with:\n {10}ref: master\n {10}fetch-depth: 0\n/
    )
  }
})

const NPM_VIEW =
  'npm view pkg@1.2.3 version --json --//registry.npmjs.org/:_authToken=secret'
const GH_VIEW = 'gh release view v1.2.3'
const GH_CREATE = 'gh release create v1.2.3 --verify-tag --generate-notes'
const PREPARE = ['install', 'test'].flatMap(command => [
  `pnpm ${command}`,
  'tree chore(release): 1.2.3',
  'without tokens'
])
const ciPublishAs = distTag => [
  'pnpm exec ci-publish',
  'tree chore(release): 1.2.3',
  `dist-tag ${distTag}`
]
const fallback = distTag => [
  `pnpm publish --access=public --no-git-checks --tag ${distTag}`,
  'tree chore(release): 1.2.3'
]

test.serial('a tag that is not a release does not count', async t => {
  t.deepEqual(
    await releaseStep(t, {
      releases: [],
      tags: [
        'nightly',
        'v1',
        'v1.3.0-beta.0',
        'v2.0.0backup',
        'v2.0.0.1',
        'vendor-v9.0.0'
      ]
    }),
    RELEASE
  )
})

test.serial('a tag outside master does not count', async t => {
  t.deepEqual(
    await releaseStep(t, { releases: [], sideTags: ['v0.9.0'] }),
    RELEASE
  )
})

test.serial('a higher release on another branch keeps latest', async t => {
  const calls = await releaseStep(t, {
    sideTags: ['v9.0.0'],
    announced: false
  })

  t.deepEqual(calls, [GH_VIEW, `${GH_CREATE} --latest=false`, NPM_VIEW])
})

test.serial('a suffixed tag does not take latest away', async t => {
  t.deepEqual(
    await releaseStep(t, { tags: ['v9.0.0backup'], announced: false }),
    [GH_VIEW, `${GH_CREATE} --latest=true`, NPM_VIEW]
  )
})

test.serial(
  'a registry that cannot answer fails without publishing',
  async t => {
    await t.throwsAsync(
      releaseStep(t, { published: false, lookupError: 'ECONNREFUSED' }),
      { message: /ECONNREFUSED/ }
    )
  }
)

test.serial('a tag whose tests fail is not published', async t => {
  const error = await t.throwsAsync(
    releaseStep(t, { published: false, tagTests: 1 })
  )

  t.false(error.calls.includes('pnpm exec ci-publish'))
})

test.serial('a failed announcement still publishes to npm', async t => {
  const error = await t.throwsAsync(
    releaseStep(t, { published: false, announced: false, creation: 1 })
  )

  t.true(error.calls.includes('pnpm exec ci-publish'))
})

test.serial('a newer prerelease does not take latest away', async t => {
  t.deepEqual(await releaseStep(t, { releases: ['1.2.3', '2.0.0-beta.0'] }), [
    GH_VIEW,
    NPM_VIEW
  ])
  t.deepEqual(
    await releaseStep(t, {
      releases: ['1.2.3', '2.0.0-beta.0'],
      announced: false
    }),
    [GH_VIEW, `${GH_CREATE} --latest=true`, NPM_VIEW]
  )
})

test.serial('a commit git cannot find fails instead of releasing', async t => {
  await t.throwsAsync(releaseStep(t, { unknownCommit: true }), {
    message: /no such commit/
  })
})

test.serial('a commit no release contains is released', async t => {
  t.deepEqual(await releaseStep(t, { releases: [] }), RELEASE)
})

for (const { title, expected, ...options } of [
  {
    title: 'a released commit is not released again',
    expected: [GH_VIEW, NPM_VIEW]
  },
  {
    title: 'a version missing from npm is published from its tag',
    published: false,
    expected: [GH_VIEW, NPM_VIEW, ...PREPARE, ...ciPublishAs('latest')]
  },
  {
    title: 'pnpm publishes what ci-publish could not',
    published: false,
    ciPublish: 1,
    expected: [
      GH_VIEW,
      NPM_VIEW,
      ...PREPARE,
      ...ciPublishAs('latest'),
      ...fallback('latest')
    ]
  },
  {
    title: 'a release missing from GitHub is announced',
    announced: false,
    expected: [GH_VIEW, `${GH_CREATE} --latest=true`, NPM_VIEW]
  },
  {
    title: 'a superseded release is repaired without taking over latest',
    releases: ['1.2.3', '1.10.0'],
    published: false,
    announced: false,
    ciPublish: 1,
    expected: [
      GH_VIEW,
      `${GH_CREATE} --latest=false`,
      NPM_VIEW,
      ...PREPARE,
      ...ciPublishAs('backfill'),
      ...fallback('backfill')
    ]
  }
]) {
  test.serial(title, async t => {
    t.deepEqual(await releaseStep(t, options), expected)
  })
}

test.serial('a publish that fails again fails the step', async t => {
  await t.throwsAsync(
    releaseStep(t, { published: false, ciPublish: 1, pnpmPublish: 1 })
  )
})

test('a pending release run is never replaced by a newer one', t => {
  t.regex(workflow, /\nconcurrency:\n(?: {2}.*\n)*? {2}queue: max\n/)
  t.regex(workflow, /\n {2}cancel-in-progress: false\n/)
})

test.serial('a rejected release push leaves no tag behind', async t => {
  const { origin, clone } = await cloneThenMoveMaster(t)
  await commit(clone, 'chore(release): 1.2.3')
  await git(clone, 'tag', '-a', 'v1.2.3', '-m', 'v1.2.3')

  const [file, ...args] = pkg.scripts['release:tags'].split(' ')
  await t.throwsAsync(run(clone, file, args))
  t.is(await git(origin, 'tag', '--list'), '')
})

test.serial('a moved master does not block the contributors push', async t => {
  const { origin, clone } = await cloneThenMoveMaster(t)
  await commit(clone, 'build: contributors')
  fs.writeFileSync(path.join(clone, 'package.json'), '{ "left": "by install" }')

  await run(clone, 'bash', [
    '-e',
    '-c',
    scriptOf('contributors', 'Push changes')
  ])

  t.is(
    await git(origin, 'log', '-1', '--format=%s', 'master'),
    'build: contributors'
  )
})

test('the publish fallback ignores the lockfile an install leaves behind', t => {
  t.regex(pkg.scripts.postrelease, /pnpm publish [^)]*--no-git-checks/)
})

const PUBLISH = 'pnpm publish --access=public --no-git-checks'
const PUSHED = ['pnpm release:tags', 'pnpm release:github']

for (const { title, failing, expected, fails = false } of [
  {
    title: 'a release publishes once when ci-publish works',
    failing: [],
    expected: [...PUSHED, 'ci-publish']
  },
  {
    title: 'a release falls back to pnpm when ci-publish fails',
    failing: ['ci-publish'],
    expected: [...PUSHED, 'ci-publish', PUBLISH]
  },
  {
    title: 'a release that no publisher can publish fails',
    failing: ['ci-publish', 'publish'],
    expected: [...PUSHED, 'ci-publish', PUBLISH],
    fails: true
  },
  {
    title: 'a rejected push publishes nothing',
    failing: ['release:tags'],
    expected: PUSHED.slice(0, 1),
    fails: true
  },
  {
    title: 'a failed GitHub release publishes nothing',
    failing: ['release:github'],
    expected: PUSHED,
    fails: true
  }
]) {
  test(title, async t => {
    const dir = tmpdir(t)
    const log = 'calls'
    const calls = path.join(dir, log)
    const patterns = [...failing, "''"].join('|')
    stub(
      dir,
      'pnpm',
      `echo "pnpm $*" >> ${log}\ncase $1 in ${patterns}) exit 1 ;; esac`
    )
    stub(
      dir,
      'ci-publish',
      `echo ci-publish >> ${log}; exit ${Number(
        failing.includes('ci-publish')
      )}`
    )

    const release = run(dir, 'sh', ['-c', pkg.scripts.postrelease], {
      PATH: `${dir}:${process.env.PATH}`
    })
    await (fails ? t.throwsAsync(release) : release)

    t.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), expected)
  })
}

test('the changelog preset is a declared dependency', t => {
  const [, preset] = pkg.scripts['release:changelog'].match(/-p (\S+)/)
  t.truthy(pkg.devDependencies[`conventional-changelog-${preset}`])
})

test('every sandbox path has a space in its own name', t => {
  t.true(path.basename(tmpdir(t)).includes(' '))
})

test('only the git variables are stripped from the environment', t => {
  t.deepEqual(
    withoutGitVariables({
      GIT_DIR: '.git',
      GIT_INDEX_FILE: 'index',
      GIT_WORK_TREE: '.',
      GITHUB_SHA: 'sha',
      PATH: '/bin'
    }),
    { GITHUB_SHA: 'sha', PATH: '/bin' }
  )
})

test.serial(
  'an inherited git environment does not reach the sandbox',
  async t => {
    const outer = tmpdir(t)
    const inner = tmpdir(t)
    await git(outer, 'init', '-q')
    const { env } = process
    t.teardown(() => {
      process.env = env
    })

    process.env = { ...env, GIT_DIR: path.join(outer, '.git') }
    await git(inner, 'init', '-q')
    await commit(inner, 'feat: sandbox')

    t.is(await git(inner, 'log', '-1', '--format=%s'), 'feat: sandbox')
    t.true(fs.existsSync(path.join(inner, '.git')))
    t.is(await git(outer, 'for-each-ref'), '')
  }
)
