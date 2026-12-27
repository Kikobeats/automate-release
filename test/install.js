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
