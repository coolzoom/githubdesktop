import { describe, it } from 'node:test'
import assert from 'node:assert'
import { existsSync } from 'fs'
import { chmod, mkdir, symlink, writeFile } from 'fs/promises'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { exec } from 'dugite'

import {
  cleanAppleDoubleDirectory,
  cleanUntrackedAppleDoubleFiles,
  clone,
  git,
  isAppleDoubleFile,
  isDotUnderscorePath,
} from '../../../src/lib/git'
import { setupEmptyRepository } from '../../helpers/repositories'
import { makeCommit } from '../../helpers/repository-scaffolding'
import { getStatusOrThrow } from '../../helpers/status'
import { createTempDirectory } from '../../helpers/temp'

const appleDoublePayload = Buffer.from([
  0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00,
])

describe('git/apple-double', () => {
  describe('isDotUnderscorePath', () => {
    it('identifies AppleDouble-style basename candidates', () => {
      assert.equal(isDotUnderscorePath('._README.md'), true)
      assert.equal(isDotUnderscorePath('images/._2018-02-27.jpg'), true)
      assert.equal(isDotUnderscorePath('images\\._2018-02-27.jpg'), true)
      assert.equal(isDotUnderscorePath('._.git'), true)
      assert.equal(isDotUnderscorePath('sub/._dir/'), true)
    })

    it('rejects non-AppleDouble names', () => {
      assert.equal(isDotUnderscorePath('._'), false)
      assert.equal(isDotUnderscorePath('.git'), false)
      assert.equal(isDotUnderscorePath('.DS_Store'), false)
      assert.equal(isDotUnderscorePath('dir._/file.txt'), false)
      assert.equal(isDotUnderscorePath('images/photo.jpg'), false)
    })
  })

  describe('isAppleDoubleFile', () => {
    it('matches only regular files with AppleDouble magic header', async t => {
      const dir = await createTempDirectory(t)
      const valid = path.join(dir, '._valid.jpg')
      const plain = path.join(dir, '._plain.txt')
      const shortFile = path.join(dir, '._short')
      const subDir = path.join(dir, '._folder')
      const link = path.join(dir, '._link')

      await writeFile(valid, appleDoublePayload)
      await writeFile(plain, 'plain text\n')
      await writeFile(shortFile, Buffer.from([0x00, 0x05, 0x16]))
      await mkdir(subDir)
      if (!__WIN32__) {
        await symlink(valid, link)
      }

      assert.equal(await isAppleDoubleFile(valid), true)
      assert.equal(await isAppleDoubleFile(plain), false)
      assert.equal(await isAppleDoubleFile(shortFile), false)
      assert.equal(await isAppleDoubleFile(subDir), false)
      if (!__WIN32__) {
        assert.equal(await isAppleDoubleFile(link), false)
      }
      assert.equal(await isAppleDoubleFile(path.join(dir, '._missing')), false)
    })
  })

  describe('cleanUntrackedAppleDoubleFiles', () => {
    it('deletes only genuine AppleDouble files inside the working directory', async t => {
      const root = await createTempDirectory(t)
      const repoDir = path.join(root, 'repo')
      const outside = path.join(root, '._outside')
      const valid = path.join(repoDir, 'images', '._photo.jpg')
      const plain = path.join(repoDir, '._normal.txt')

      await mkdir(path.dirname(valid), { recursive: true })
      await writeFile(outside, appleDoublePayload)
      await writeFile(valid, appleDoublePayload)
      await writeFile(plain, 'keep me\n')

      const removed = await cleanUntrackedAppleDoubleFiles(repoDir, [
        'images/._photo.jpg',
        '._normal.txt',
        '../._outside',
      ])

      assert.equal(removed, 1)
      assert.equal(existsSync(valid), false)
      assert.equal(existsSync(plain), true)
      assert.equal(existsSync(outside), true)
    })
  })

  describe('cleanAppleDoubleDirectory', () => {
    it('cleans nested AppleDouble files while preserving .git and regular files', async t => {
      const dir = await createTempDirectory(t)
      const gitInternal = path.join(dir, '.git', '._keep')
      const rootAd = path.join(dir, '._.git')
      const nestedAd = path.join(dir, 'images', '._20210117_173334.jpg')
      const nestedPlain = path.join(dir, 'images', '._notes.txt')
      const regular = path.join(dir, 'images', '20210117_173334.jpg')

      await mkdir(path.dirname(gitInternal), { recursive: true })
      await mkdir(path.dirname(nestedAd), { recursive: true })
      await writeFile(gitInternal, appleDoublePayload)
      await writeFile(rootAd, appleDoublePayload)
      await writeFile(nestedAd, appleDoublePayload)
      await writeFile(nestedPlain, 'user file\n')
      await writeFile(regular, 'jpeg-bytes')

      const removed = await cleanAppleDoubleDirectory(dir)

      assert.equal(removed, 2)
      assert.equal(existsSync(rootAd), false)
      assert.equal(existsSync(nestedAd), false)
      assert.equal(existsSync(gitInternal), true)
      assert.equal(existsSync(nestedPlain), true)
      assert.equal(existsSync(regular), true)
    })
  })

  describe('git integration on macOS', () => {
    it('sets COPYFILE_DISABLE=1 when running git on macOS', async t => {
      if (!__DARWIN__) {
        return
      }
      const repo = await setupEmptyRepository(t)
      const result = await git(
        ['-c', 'alias.showenv=!printf %s "$COPYFILE_DISABLE"', 'showenv'],
        repo.path,
        'checkCopyfileDisable'
      )
      assert.equal(result.stdout.trim(), '1')
    })

    it('cleans untracked AppleDouble files during getStatus while preserving tracked and non-AppleDouble files', async t => {
      const repo = await setupEmptyRepository(t)
      const tracked = path.join(repo.path, '._tracked.bin')
      const untrackedAd = path.join(repo.path, 'images', '._2018-02-27.jpg')
      const untrackedRootAd = path.join(repo.path, '._.git')
      const untrackedPlain = path.join(repo.path, '._normal.txt')

      await writeFile(tracked, appleDoublePayload)
      await exec(['add', '._tracked.bin'], repo.path)
      await exec(['commit', '-m', 'add tracked file'], repo.path)
      // Modify tracked file while keeping AppleDouble magic bytes.
      await writeFile(
        tracked,
        Buffer.concat([appleDoublePayload, Buffer.from([0x01])])
      )

      await mkdir(path.dirname(untrackedAd), { recursive: true })
      await writeFile(untrackedAd, appleDoublePayload)
      await writeFile(untrackedRootAd, appleDoublePayload)
      await writeFile(untrackedPlain, 'plain text\n')

      const status = await getStatusOrThrow(repo)
      const paths = status.workingDirectory.files.map(f => f.path).sort()

      if (__DARWIN__) {
        assert.deepStrictEqual(paths, ['._normal.txt', '._tracked.bin'])
        assert.equal(existsSync(untrackedAd), false)
        assert.equal(existsSync(untrackedRootAd), false)
        assert.equal(existsSync(untrackedPlain), true)
        assert.equal(existsSync(tracked), true)
      } else {
        assert.deepStrictEqual(paths, [
          '._.git',
          '._normal.txt',
          '._tracked.bin',
          'images/._2018-02-27.jpg',
        ])
      }
    })

    it('cleans AppleDouble files created during clone on macOS', async t => {
      if (!__DARWIN__) {
        return
      }

      const source = await setupEmptyRepository(t)
      await makeCommit(source, {
        commitMessage: 'initial commit',
        entries: [{ path: 'README.md', contents: 'hello\n' }],
      })

      const hooksDir = await createTempDirectory(t)
      const postCheckout = path.join(hooksDir, 'post-checkout')
      await writeFile(
        postCheckout,
        [
          '#!/bin/sh',
          "printf '\\000\\005\\026\\007\\000\\002\\000\\000' > ._README.md",
          "printf 'keep me\\n' > ._normal.txt",
        ].join('\n')
      )
      await chmod(postCheckout, 0o755)

      const destination = path.join(await createTempDirectory(t), 'cloned')
      const previousParams = process.env.GIT_CONFIG_PARAMETERS
      process.env.GIT_CONFIG_PARAMETERS = `'core.hooksPath=${hooksDir}'`
      try {
        await clone(pathToFileURL(source.path).href, destination, {})
      } finally {
        if (previousParams === undefined) {
          delete process.env.GIT_CONFIG_PARAMETERS
        } else {
          process.env.GIT_CONFIG_PARAMETERS = previousParams
        }
      }

      assert.equal(existsSync(path.join(destination, 'README.md')), true)
      assert.equal(existsSync(path.join(destination, '._README.md')), false)
      assert.equal(existsSync(path.join(destination, '._normal.txt')), true)
    })
  })
})
