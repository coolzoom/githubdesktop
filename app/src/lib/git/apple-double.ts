import * as FS from 'fs'
import { lstat, open, readdir, unlink, type FileHandle } from 'fs/promises'
import * as Path from 'path'

/** RFC 1740 AppleDouble file magic header (`00 05 16 07`). */
const AppleDoubleMagic = Buffer.from([0x00, 0x05, 0x16, 0x07])

const CleanupConcurrency = 16

function isDotUnderscoreName(name: string): boolean {
  return name.startsWith('._') && name.length > 2
}

/**
 * Returns whether the basename of a repository-relative path is a macOS
 * `._*` sidecar candidate.
 */
export function isDotUnderscorePath(relativePath: string): boolean {
  const trimmed = relativePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const lastSlash = trimmed.lastIndexOf('/')
  const name = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1)
  return isDotUnderscoreName(name)
}

/**
 * Checks whether `fullPath` is a regular file (never following symlinks) whose
 * first 4 bytes match the AppleDouble magic header (`00 05 16 07`).
 */
export async function isAppleDoubleFile(fullPath: string): Promise<boolean> {
  let handle: FileHandle | null = null
  try {
    const stats = await lstat(fullPath)
    if (!stats.isFile() || stats.size < AppleDoubleMagic.length) {
      return false
    }

    const noFollow = FS.constants.O_NOFOLLOW ?? 0
    handle = await open(fullPath, FS.constants.O_RDONLY | noFollow)
    const openedStats = await handle.stat()
    if (!openedStats.isFile()) {
      return false
    }

    const header = Buffer.allocUnsafe(AppleDoubleMagic.length)
    const { bytesRead } = await handle.read(
      header,
      0,
      AppleDoubleMagic.length,
      0
    )
    return (
      bytesRead === AppleDoubleMagic.length && header.equals(AppleDoubleMagic)
    )
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function deleteIfAppleDouble(fullPath: string): Promise<boolean> {
  if (!(await isAppleDoubleFile(fullPath))) {
    return false
  }

  try {
    await unlink(fullPath)
    return true
  } catch {
    return false
  }
}

async function mapLimited<T>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let nextIndex = 0
  const workerCount = Math.min(limit, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++
        await worker(items[current])
      }
    })
  )
}

/**
 * Deletes untracked `._*` files under `workingDirectory` whose contents start
 * with the AppleDouble magic header (`00 05 16 07`).
 */
export async function cleanUntrackedAppleDoubleFiles(
  workingDirectory: string,
  untrackedRelativePaths: ReadonlyArray<string>
): Promise<number> {
  const root = Path.resolve(workingDirectory)
  const rootWithSep = root.endsWith(Path.sep) ? root : `${root}${Path.sep}`

  const candidates = new Array<string>()
  for (const relativePath of untrackedRelativePaths) {
    if (!isDotUnderscorePath(relativePath)) {
      continue
    }
    const normalized = relativePath.replace(/\\/g, '/')
    const fullPath = Path.resolve(root, normalized)
    if (!fullPath.startsWith(rootWithSep)) {
      continue
    }
    candidates.push(fullPath)
  }

  let removed = 0
  await mapLimited(candidates, CleanupConcurrency, async fullPath => {
    if (await deleteIfAppleDouble(fullPath)) {
      removed++
    }
  })
  return removed
}

/**
 * Recursively removes genuine AppleDouble `._*` files under `directory`,
 * skipping `.git` directories and symlinks.
 */
export async function cleanAppleDoubleDirectory(
  directory: string
): Promise<number> {
  try {
    const rootStats = await lstat(directory)
    if (!rootStats.isDirectory()) {
      return 0
    }
  } catch {
    return 0
  }

  const dirs = [directory]
  const candidates = new Array<string>()

  while (dirs.length > 0) {
    const dir = dirs.pop()!
    let entries: ReadonlyArray<FS.Dirent>
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue
      }

      const fullPath = Path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== '.git') {
          dirs.push(fullPath)
        }
        continue
      }

      if (entry.isFile()) {
        if (isDotUnderscoreName(entry.name)) {
          candidates.push(fullPath)
        }
        continue
      }

      // Some removable/network mounts report DT_UNKNOWN, where Dirent type
      // helpers are all false; fall back to lstat in that case.
      try {
        const entryStats = await lstat(fullPath)
        if (entryStats.isSymbolicLink()) {
          continue
        }
        if (entryStats.isDirectory()) {
          if (entry.name !== '.git') {
            dirs.push(fullPath)
          }
        } else if (entryStats.isFile() && isDotUnderscoreName(entry.name)) {
          candidates.push(fullPath)
        }
      } catch {
        continue
      }
    }
  }

  let removed = 0
  await mapLimited(candidates, CleanupConcurrency, async fullPath => {
    if (await deleteIfAppleDouble(fullPath)) {
      removed++
    }
  })
  return removed
}
