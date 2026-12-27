'use strict'

const { default: test } = require('ava')
const path = require('path')
const fs = require('fs')
const os = require('os')

const install = require('../bin/init')
const pkg = require('../package.json')

const initProject = async (t, project) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'automate-release-'))
  t.teardown(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const pkgPath = path.join(cwd, 'package.json')
  fs.writeFileSync(pkgPath, JSON.stringify(project))
  await install({ cwd })
  return { cwd, result: JSON.parse(fs.readFileSync(pkgPath, 'utf8')) }
}

test("throw an error if package.json doesn't exist", async t => {
  const error = await t.throwsAsync(install())
  t.is(error.name, 'TypeError')
})

test('keep the dependencies and hooks the project already has', async t => {
  const { result } = await initProject(t, {
    devDependencies: { got: '~16.3.2' },
    'nano-staged': { '*.md': ['standard-markdown'] },
    'simple-git-hooks': { 'pre-push': 'npm test' }
  })

  t.is(result.devDependencies.got, '~16.3.2')
  t.is(result.devDependencies.ava, pkg.devDependencies.ava)
  t.deepEqual(result['nano-staged']['*.md'], ['standard-markdown'])
  t.deepEqual(result['nano-staged']['*.js'], pkg['nano-staged']['*.js'])
  t.is(result['simple-git-hooks']['pre-push'], 'npm test')
  t.is(
    result['simple-git-hooks']['pre-commit'],
    pkg['simple-git-hooks']['pre-commit']
  )
})

test('write the workflows inside the target project', async t => {
  const { cwd, result } = await initProject(t, {})

  t.true(fs.existsSync(path.join(cwd, '.github/workflows/main.yml')))
  t.is(result.scripts['release:tags'], pkg.scripts['release:tags'])
})

test('copy only workflows GitHub can run', async t => {
  const { cwd } = await initProject(t, {})
  const workflows = path.join(cwd, '.github/workflows')
  const inert = fs.readdirSync(workflows).filter(file => {
    const content = fs.readFileSync(path.join(workflows, file), 'utf8')
    return !/^on:/m.test(content) || !/^jobs:/m.test(content)
  })

  t.deepEqual(inert, [])
})

test('keep the scripts the project wrote itself', async t => {
  const scripts = {
    postinstall: 'patch-package',
    prerelease: 'npm run build',
    update: 'pnpm up',
    'update:check': 'pnpm outdated'
  }
  const { result } = await initProject(t, { scripts })

  for (const [name, value] of Object.entries(scripts)) {
    t.is(result.scripts[name], value)
  }
})

for (const [name, value] of [
  ['postinstall', 'husky install'],
  ['prerelease', 'git-authors-cli'],
  ['prerelease', 'npm run update:check'],
  ['prerelease', 'npm run update:check && git-authors-cli'],
  ['prerelease', 'npm run update:check && npm run contributors'],
  ['update', 'ncu -a'],
  ['update', 'ncu -u'],
  ['update:check', 'ncu -- --error-level 2']
]) {
  test(`remove the '${name}: ${value}' an older version wrote`, async t => {
    const { result } = await initProject(t, { scripts: { [name]: value } })

    t.false(name in result.scripts)
  })
}

test('replace lint-staged with nano-staged', async t => {
  const { result } = await initProject(t, {
    'lint-staged': { '*.js': ['prettier-standard'] }
  })

  t.false('lint-staged' in result)
})

const binsOf = dependency => {
  const { bin = {} } = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '../node_modules', dependency, 'package.json')
    )
  )
  return typeof bin === 'string'
    ? [dependency.split('/').pop()]
    : Object.keys(bin)
}

const programsOf = script =>
  script
    .replace(/\$\((?:[^()]|\([^()]*\))*\)/g, '')
    .replace(/"[^"]*"|'[^']*'/g, '')
    .split(/&&|\|\||[()]/)
    .map(command => command.trim().split(' '))
    .flatMap(([program, argument]) =>
      program === 'c8' ? [program, argument] : [program]
    )
    .filter(Boolean)

test('every program the written scripts run is installed with them', async t => {
  const { result } = await initProject(t, {})
  const available = new Set([
    'git',
    'node',
    'pnpm',
    'true',
    ...Object.keys(result.devDependencies).flatMap(binsOf)
  ])
  const missing = Object.values(result.scripts)
    .flatMap(programsOf)
    .filter(program => !available.has(program))

  t.deepEqual(missing, [])
})
