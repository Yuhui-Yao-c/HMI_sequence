import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

const signature = Buffer.from('MT8000Series')

export function mt8000Project(input) {
  const stat = statSync(input, { throwIfNoEntry: false })
  const candidates = stat?.isDirectory() ? [join(input, 'project'), join(input, 'mt8000', 'project')] : [input]
  for (const file of candidates) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue
    const fd = openSync(file, 'r')
    try {
      const head = Buffer.alloc(signature.length)
      if (readSync(fd, head, 0, head.length, 0) === head.length && head.equals(signature)) return file
    } finally {
      closeSync(fd)
    }
  }
  return null
}

export function compiledInDirectory(directory) {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && extname(entry.name).toLowerCase() === '.exob')
  if (files.length > 1) throw new Error('目录中有多个 .exob，请指定要解析的编译文件：' + directory)
  return files.length ? join(directory, files[0].name) : null
}

export function companion(file, extension) {
  const directory = dirname(file)
  const name = basename(file, extname(file)) + extension
  const exact = join(directory, name)
  if (statSync(exact, { throwIfNoEntry: false })?.isFile()) return exact
  const matches = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase() === name.toLowerCase())
  if (matches.length > 1) throw new Error('同名编译或工程文件不唯一：' + name)
  return matches.length ? join(directory, matches[0].name) : null
}
