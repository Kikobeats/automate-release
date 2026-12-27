#!/usr/bin/env node

'use strict'

const { white, red, gray } = require('./colors')
const { get, forEach, set } = require('lodash')
const jsonFuture = require('json-future')
const link = require('terminal-link')
const fs = require('fs-extra')
const path = require('path')

const rootPkg = require('../package.json')

const MERGED_KEYS = ['devDependencies', 'nano-staged', 'simple-git-hooks']

const LEGACY_SCRIPTS = {
  postinstall: ['husky install'],
  prerelease: [
    'git-authors-cli',
    'npm run update:check',
    'npm run update:check && git-authors-cli',
    'npm run update:check && npm run contributors'
  ],
  update: ['ncu -a', 'ncu -u'],
  'update:check': ['ncu -- --error-level 2']
}

const highlight = command => `\`${white(command)}\``

require('update-notifier')({ pkg: rootPkg }).notify()

const processError = error =>
  console.log(red(error.message || error)) || process.exit(1)

module.exports = async ({ cwd } = {}) => {
  const pkgPath = path.join(cwd, 'package.json')

  if (!fs.existsSync(pkgPath)) {
    return processError({
      message: 'First, you need to initialize `package.json`.'
    })
  }

  const pkg = require(pkgPath)

  forEach(MERGED_KEYS, key => {
    set(pkg, key, { ...get(pkg, key), ...get(rootPkg, key) })
  })

  forEach(
    [
      'commitlint.extends',
      'scripts.contributors',
      'scripts.postrelease',
      'scripts.release',
      'scripts.release:changelog',
      'scripts.release:commit',
      'scripts.release:github',
      'scripts.release:tag',
      'scripts.release:tags',
      'scripts.release:version',
      'scripts.test'
    ],
    key => {
      const value = get(rootPkg, key)
      set(pkg, key, value)
    }
  )

  forEach(LEGACY_SCRIPTS, (values, name) => {
    if (values.includes(get(pkg, ['scripts', name]))) delete pkg.scripts[name]
  })

  delete pkg['lint-staged']

  jsonFuture.save(pkgPath, pkg)
  await fs.copy(
    path.resolve(__dirname, '../.github'),
    path.join(cwd, '.github')
  )

  console.log()
  console.log(
    gray(
      ` ${white(
        link(
          'automate-release',
          'https://help.github.com/articles/creating-a-personal-access-token-for-the-command-line/'
        )
      )} installed 🎉`
    )
  )
  console.log()
  console.log(
    gray(
      ` Remember to setup on ${white(
        link(
          'GitHub',
          'https://docs.github.com/en/actions/reference/encrypted-secrets'
        )
      )}:`
    )
  )
  console.log()
  console.log(
    gray(
      `   - ${highlight(
        link(
          'GIT_USERNAME',
          'https://docs.github.com/en/get-started/getting-started-with-git/setting-your-username-in-git'
        )
      )}`
    )
  )
  console.log(
    gray(
      `   - ${highlight(
        link(
          'GIT_EMAIL',
          'https://docs.github.com/en/github/setting-up-and-managing-your-github-user-account/managing-email-preferences/setting-your-commit-email-address'
        )
      )}`
    )
  )
  console.log(
    gray(
      `   - ${highlight(
        link('NPM_TOKEN', 'https://github.com/bahmutov/ci-publish#how-to-use')
      )}`
    )
  )
  console.log()
  console.log(
    gray(
      ` or write them in .envrc file and run ${highlight(
        'automate-release --tokens'
      )}`
    )
  )
  console.log()
  console.log(gray(' Also, GitHub Actions write permissions are needed:\n'))
  console.log(
    gray(
      '   - Actions > General > Workflow Permissions > Read and write permissions'
    )
  )
}
