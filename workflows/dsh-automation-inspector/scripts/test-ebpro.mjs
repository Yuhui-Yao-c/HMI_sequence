import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readSections } from '../assets/ebpro-format.mjs'
import { mt8000Project } from '../assets/ebpro-input.mjs'

const ascii = value => Buffer.from(value, 'latin1')
const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b }
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b }
const ordinary = '字"HA"\t首页\r\nA\\n'
const concat = Buffer.concat

function handle(strings) {
  const states = strings.map(string => {
    const value = Buffer.from(string)
    const header = Buffer.alloc(21)
    header.writeUInt16LE(value.length, 14)
    header[16] = 2 // Nonzero formatting field adjacent to the length.
    return concat([header, value, Buffer.alloc(1)])
  })
  return concat([ascii('HA\x04'), u16(states.length), ...states])
}

function control(type, size, field, data) {
  const raw = Buffer.alloc(2 + size)
  raw.write(type)
  raw.writeUInt16LE(size, 2)
  data.copy(raw, field)
  return raw
}

function windowRow(id, records) {
  const h = Buffer.alloc(20)
  h.write('WI')
  h.writeUInt16LE(id, 2)
  h.writeUInt16LE(records.length, 8)
  return concat([h, ...records])
}

function fixture({ count = 2, event = 2, typeCode = 42, records, resources } = {}) {
  const tx = control('TX', 15, 15, u16(0))
  const el = index => control('EL', 233, 113, u16(index))
  const address = concat([Buffer.of(9), u16(6), u32(0), u32(typeCode)])
  const ne = control('NE', 32, 19, address)
  const [first, second] = records ?? [[tx, ne, el(event)], [tx, el(1)]]
  const wi = concat([windowRow(7, first), windowRow(23, second)])
  const pool = resources ?? [handle([ordinary, '', '终'.repeat(190)]), handle(['no number']), handle(['123 - Cat.09 / [abc]'])]
  const names = [7, 23].map(id => {
    const row = Buffer.alloc(62)
    row.writeUInt16LE(id)
    row.write('Shared', 2)
    return row
  })
  const tag = Buffer.from('Main.Step')
  const tg = concat([Buffer.of(9, 0, 0, 0, 0), u32(1), u16(tag.length), tag, u32(42), Buffer.alloc(5)])
  return concat([ascii('MT8000Series'), ascii('WINDOW'), u32(wi.length), u16(2), wi,
    ascii('HANDLE'), u16(pool.length), ...pool,
    ascii('ME\x09\x00EVENT_LOG\x00\x01'), u32(count), ascii('DATA_LOG'),
    ascii('WINAME'), u16(2), ...names, ascii('LABE_LIB'), u16(1), Buffer.of(1, 249, 248),
    ascii('L'), Buffer.alloc(249, 65), Buffer.alloc(248, 66), ascii('ENHANCEDTAGS_L32'),
    ascii('TAG_DATA'), u16(1), ascii('TG'), u32(tg.length), tg])
}

test('counted windows, state lengths, unordered event handles and typed tag references', () => {
  const s = readSections(fixture())
  assert.deepEqual(s.warnings, [])
  assert.deepEqual([...s.names.keys()], [7, 23])
  assert.equal(s.names.get(7).name, s.names.get(23).name)
  assert.deepEqual(s.handles[0].recs.map(r => r.text), [ordinary, '', '终'.repeat(190)])
  assert.deepEqual(s.events.map(e => [e.windowId, e.handle]), [[7, 2], [23, 1]])
  assert.equal(s.controls.find(c => c.type === 'NE').tagRefs[0].index, 0)
  assert.equal(s.tags.entries[0].name, 'Main.Step')
  assert.deepEqual([s.library[0].s1.length, s.library[0].s2.length], [249, 248])
})

test('mismatching event counts and out-of-range handles remain unverified', () => {
  for (const data of [fixture({ count: 1 }), fixture({ event: 9 })]) {
    const s = readSections(data)
    assert.equal(s.events, null)
    assert.equal(s.eventSource, 'unverified')
    assert.ok(s.warnings.length)
  }
  assert.equal(readSections(fixture({ typeCode: 43 })).controls.find(c => c.type === 'NE').tagRefs, undefined)
})

test('truncated library and unknown handle layouts preserve independently readable sections', () => {
  const raw = fixture()
  const cut = readSections(raw.subarray(0, raw.indexOf('LABE_LIB') + 13))
  assert.equal(cut.library, null)
  assert.equal(cut.names.size, 2)
  raw[raw.indexOf('HANDLE') + 10] = 0xff
  const unknown = readSections(raw)
  assert.equal(unknown.handles, null)
  assert.equal(unknown.events, null)
  assert.equal(unknown.runtime.controls.length, 5)
  assert.ok(unknown.warnings.some(w => w.startsWith('HANDLE')))
})

function combo(size, mode, shortIndex, longIndex, addressType = 6) {
  const raw = control('CB', size, 24, u16(shortIndex))
  raw[17] = mode
  raw.writeUInt16LE(addressType, 18)
  if (45 + 2 <= raw.length) raw.writeUInt16LE(longIndex, 45)
  return raw
}

test('display layouts select typed handle fields, independent of resource order', () => {
  const specs = [
    ['TS', 99, 93], ['FK', 79, 71], ['FK', 83, 71], ['FK', 91, 71],
    ['BL', 69, 65], ['MS', 145, 95], ['WL', 77, 71], ['WL', 161, 71],
    ['SW', 137, 115], ['OL', 179, 102], ['MV', 115, 76], ['FS', 13, 13],
  ]
  const records = specs.map(([kind, size, field], i) => control(kind, size, field, u16(i % 2)))
  // Both potential CB fields contain valid but different handles.
  records.push(combo(78, 0, 1, 0), combo(180, 2, 1, 0))
  const s = readSections(fixture({ records: [records, []], count: 0 }))
  assert.deepEqual(s.warnings, [])
  assert.deepEqual(s.controls.map(c => [c.textUse, c.textRefOff - c.off, c.textHandle]), [
    ...specs.map(([, , field], i) => ['display', field, i % 2]),
    ['display', 24, 1], ['display', 45, 0],
  ])
})

test('unsupported layouts, wrong target kinds, sentinels and truncated prefixes do not assign windows', () => {
  const records = [
    control('WL', 98, 71, u16(0)), control('TS', 98, 93, u16(0)), control('ZZ', 99, 93, u16(0)),
    control('BL', 69, 65, u16(0xffff)), control('FK', 79, 71, u16(99)), control('FS', 13, 13, u16(1)),
    combo(30, 0, 0, 0), combo(78, 2, 0, 0), combo(180, 9, 0, 0), combo(180, 2, 0, 0, 5),
  ]
  const resources = [handle(['零号句柄']), concat([ascii('HA\x01'), u16(0)])]
  const s = readSections(fixture({ records: [records, []], resources, count: 0 }))
  assert.equal(s.controls.length, records.length)
  assert.ok(s.controls.every(c => c.textHandle === undefined && c.textRefOff === undefined && c.textUse === undefined))
})

test('exports distinct resource and window identities, multiple display uses and independent event uses', t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ebpro-owners-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const el = index => control('EL', 233, 113, u16(index))
  const first = [control('TS', 99, 93, u16(0)), combo(78, 0, 0, 2), control('FK', 79, 71, u16(1)), el(3), el(4)]
  const second = [control('BL', 69, 65, u16(0)), control('TS', 99, 93, u16(3))]
  const resources = [handle(['状态一', '状态二']), handle(['同名']), handle(['同名']), handle(['共享事件']), handle(['仅事件'])]
  const input = path.join(dir, 'project')
  const out = path.join(dir, 'out')
  fs.writeFileSync(input, fixture({ records: [first, second], resources, count: 2 }))
  const cli = fileURLToPath(new URL('../assets/ebpro-decode.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, input, out], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const stats = JSON.parse(fs.readFileSync(path.join(out, '08-统计.json')))
  assert.equal(stats.evidence.screenText, 'control-handle')
  assert.deepEqual(stats.objects.map(o => o.windowIds), [[7, 23], [7], [], [23], []])
  assert.deepEqual(stats.objects.map(o => o.screenSource), ['BL+CB+TS', 'FK', undefined, 'TS', undefined])
  assert.deepEqual(stats.screens.map(s => s.textObjects), [2, 2])
  assert.deepEqual(stats.events.map(e => e.handle), [3, 4])
  assert.equal(stats.counts.nonEventTextObjects, 3)
  assert.equal(stats.counts.screenTextObjects, 3)
  assert.equal(stats.counts.unassignedTextObjects, 1)
  const tsv = name => fs.readFileSync(path.join(out, name), 'utf8').trimEnd().split('\n').slice(1).map(row => row.split('\t'))
  assert.deepEqual(tsv('11-文字对象.tsv').map(r => r[13]), ['BL+CB+TS', 'BL+CB+TS', 'FK', '待确认', 'TS'])
  assert.deepEqual(tsv('15-窗口控件.tsv').map(r => r.slice(9)), [
    ['93', '画面'], ['24', '画面'], ['71', '画面'], ['113', '事件'], ['113', '事件'], ['65', '画面'], ['93', '画面'],
  ])
  assert.match(fs.readFileSync(path.join(out, 'HMI解码报告.md'), 'utf8'), /非事件文字对象 3 \/ 已归属 2 \/ 待确认 1/)
})

test('file, package directory, auto CLI, TSV escaping and reused output directory', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "MT8000 O'Brien "))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const inner = path.join(root, 'mt8000')
  fs.mkdirSync(inner)
  const source = path.join(inner, 'project')
  fs.writeFileSync(source, fixture())
  const out = path.join(root, 'output')
  for (const input of [source, inner, root]) assert.equal(mt8000Project(input), source)
  const cli = fileURLToPath(new URL('../assets/hmi-auto-decode.mjs', import.meta.url))
  const run = input => {
    const r = spawnSync(process.execPath, [cli, input, out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(fs.readFileSync(path.join(out, '08-统计.json'), 'utf8'))
  }
  const stats = run(root)
  assert.deepEqual(stats.objects[0].windowIds, [7, 23])
  assert.equal(stats.objects[0].recs[0].text, ordinary)
  const lines = fs.readFileSync(path.join(out, '11-文字对象.tsv'), 'utf8').trimEnd().split('\n')
  assert.equal(lines.length, 3)
  assert.match(lines[1], /""HA""\\t首页\\r\\nA\\\\n/)
  const keep = path.join(out, 'keep.txt')
  fs.writeFileSync(keep, 'keep')
  fs.writeFileSync(source, fixture({ count: 3 }))
  assert.equal(run(source).counts.events, null)
  assert.equal(fs.readFileSync(path.join(out, '12-报警事件.tsv'), 'utf8').trimEnd().split('\n').length, 1)
  assert.ok(fs.readFileSync(path.join(out, '17-待核对事件.tsv'), 'utf8').includes('no number'))
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep')
})

test('paired .emtp files use the matching compilation, including mixed-case extensions', t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ebpro-companion-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const emtp = path.join(dir, 'Display.EMTP')
  const exob = path.join(dir, 'display.EXOB')
  const dest = path.join(dir, 'out')
  fs.writeFileSync(emtp, 'authoring')
  fs.writeFileSync(exob, fixture())
  const cli = fileURLToPath(new URL('../assets/hmi-auto-decode.mjs', import.meta.url))
  for (const input of [dir, emtp]) {
    const result = spawnSync(process.execPath, [cli, input, dest], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const { source } = JSON.parse(fs.readFileSync(path.join(dest, '08-统计.json')))
    assert.equal(source.exob.path, exob)
    assert.equal(source.emtp.path, emtp)
  }
  fs.writeFileSync(path.join(dir, 'Unrelated.exob'), fixture())
  const ambiguous = spawnSync(process.execPath, [cli, dir, dest], { encoding: 'utf8' })
  assert.notEqual(ambiguous.status, 0)
  assert.match(ambiguous.stderr, /多个 .exob/)
})
