import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readSections } from '../assets/ebpro-format.mjs'
import { mt8000Project } from '../assets/ebpro-input.mjs'

import { prepareLayout } from '../assets/ebpro-layout.mjs'
import { readGraphics } from '../assets/ebpro-graphics.mjs'
import { buildVariables } from '../assets/ebpro-variables.mjs'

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


function setRect(raw, start, rect) {
  rect.forEach((value,i) => raw.writeInt16LE(value,start + 2*i))
  return raw
}

test('window-local signed geometry, inherited windows, bounded FK and CB action targets', () => {
  function fk(action,target,size=79) {
    const raw = setRect(control('FK',size,59,Buffer.of(action)),7,[-10,2,80,40])
    raw.writeUInt16LE(target,60)
    return raw
  }
  const address = Buffer.alloc(21)
  Buffer.from([0,4,0,255]).copy(address)
  function combo(op,payload) {
    const actions = concat([u16(1),u32(1),u32(1),u32(1),u16(op),u16(10),u32(payload.length),payload,u32(0)])
    return setRect(control('CB',35 + actions.length - 2,35,actions),9,[30,20,50,40])
  }
  const wc = setRect(control('WC',41,16,address),8,[0,883,1914,980])
  u16(23).copy(wc,37)
  wc[39] = 8
  const fixed = combo(300,Buffer.of(1,0,0,23,0)), conditional = combo(102,concat([u16(1),address]))
  const broken = Buffer.from(fixed)
  broken.writeUInt32LE(900,broken.length - 4)
  const first = [fk(0,23),fk(2,98),fk(8,23),fk(1,23),fk(3,23),fk(0,23,80),fixed,conditional,wc,broken]
  const buf = fixture({records:[first,[wc,wc,conditional]]})
  const sec = readSections(buf), wi=sec.runtime.windows.get(7)
  buf.writeUInt16LE(23,wi.off+10)
  buf.writeUInt16LE(65535,wi.off+12)
  const layout=prepareLayout(buf,sec), cs=layout.groups.get(7)
  assert.deepEqual(wi.underlays,[23])
  assert.deepEqual(cs[0].box,[-10,2,80,40])
  assert.equal(cs[0].navigation[0].target,23)
  assert.ok(!cs[1].navigation && !cs[2].navigation)
  assert.deepEqual(cs.slice(3,5).map(c => c.navigation[0].target),[undefined,undefined])
  assert.ok(!cs[5].navigation && !cs[5].box)
  assert.equal(cs[6].navigation[0].target,23)
  assert.deepEqual([cs[7].navigation[0].kind,cs[7].navigation[0].conditionOff],['同址条件显示',cs[8].off])
  assert.deepEqual(cs[7].navigation[0].anchor,[0,883])
  assert.equal(cs[9].navigation,undefined)
  assert.equal(layout.groups.get(23)[2].navigation,undefined)
})

test('tag index zero, secondary fields, event roles, unique lamp caption and ambiguous I/O tails', () => {
  const rect=(n,t,b,h,refs) => ({ordinal:n,type:t,box:b,textHandle:h,textUse:h==null?undefined:'display',tagRefs:refs?.map(([index,field])=>({index,field}))})
  const lamp=rect(0,'WL',[10,10,40,40],undefined,[[0,15]])
  const tx=rect(1,'TX',[43,10,104,40],1)
  const ts=rect(2,'TS',[0,60,90,90],0,[[0,15],[0,36],[1,57]])
  const event={...rect(3,'EL',null,0,[[1,28]]),textUse:'event'}
  const wl=rect(4,'WL',[100,60,200,90],2,[[2,15]])
  const stray=rect(5,'TX',[20,120,90,140],3)
  const cs=[lamp,tx,ts,event,wl,stray].map(c=>({...c,windowId:17}))
  const labels=[['回原','回原完成'],['轴已就绪'],['X010203  到位\nY020304  备用'],['X010203 单个点号']]
    .map((texts,handle)=>({handle,recs:texts.map((text,state)=>({text,state,at:900+state}))}))
  const tags=['Home','Status','Selector','A.X[1,2,3]','B.X[1,2,3]'].map((name,index)=>({name,index}))
  const layout={groups:new Map([[17,cs]]),windows:new Map([[17,{width:300,height:200}]])}
  const sections={tags:{entries:tags},controls:cs}
  let {uses,points}=buildVariables(sections,layout,labels)
  assert.deepEqual(uses[0].map(u=>[u.mode,u.h,u.fields]),[['lamp',1,[15]],['direct',0,[15,36]]])
  assert.deepEqual(uses[1].map(u=>u.mode),['auxiliary','event'])
  assert.deepEqual(uses[2].map(u=>[u.mode,u.h]),[['pointList',undefined]])
  assert.deepEqual(points.map(p=>[p.code,p.tags]),[['X010203',[3,4]],['Y020304',[]]])
  assert.equal(points[1].off,900+Buffer.byteLength('X010203  到位\n'))
  cs.push({...cs[0],ordinal:6,tagRefs:undefined})
  cs[2].tagRefs[1].index=2
  uses=buildVariables(sections,layout,labels).uses
  assert.deepEqual(uses[0].map(u=>u.mode),['binding','shared'])
  assert.equal(uses[2].find(u=>u.c===2).mode,'shared')
})

test('viewer escapes source text, TSV widths are stable and stale derived evidence is replaced', t => {
  const root=fs.mkdtempSync(path.join(tmpdir(),'ebpro-view-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const input=path.join(root,'case.exob'), out=path.join(root,'out')
  const literal='</script><b>原文</b>'
  const script=fileURLToPath(new URL('../assets/ebpro-decode.mjs',import.meta.url))
  function run(records,resources) {
    fs.writeFileSync(input,fixture({records,resources,count:0}))
    const r=spawnSync(process.execPath,[script,input,out],{encoding:'utf8'})
    assert.equal(r.status,0,r.stderr)
  }
  const tx=setRect(control('TX',15,15,u16(0)),7,[0,0,70,30])
  const fk=setRect(control('FK',79,59,Buffer.of(0,23,0)),7,[0,0,60,40])
  run([[tx,fk],[]],[handle([literal])])
  const read=f=>fs.readFileSync(path.join(out,f),'utf8')
  assert.ok(!read('窗口与变量.html').includes(literal))
  assert.ok(read('窗口与变量.html').includes('\\u003c/script>'))
  assert.ok(read('20-窗口跳转.tsv').includes('切换窗口'))
  run([[],[]],[])
  assert.equal(read('20-窗口跳转.tsv').trimEnd().split('\n').length,1)
  assert.ok(!read('窗口与变量.html').includes('\\u003c/script>'))
  for (const f of ['18-窗口布局.tsv','19-变量文字索引.tsv','20-窗口跳转.tsv','21-点表.tsv']){
    const [header,...rows]=read(f).split('\n').slice(0,-1)
    for(const row of rows) assert.equal(row.split('\t').length,header.split('\t').length,f)
  }
})

test('table references use type-local indices and cell geometry; unknown and duplicate assignments stay empty', () => {
  const tx = (rect) => setRect(control('TX',15,15,u16(0)),7,rect)
  function table(idx,cut=50) {
    const cell = concat([u16(1),u16(0),u16(1),u16(1),Buffer.alloc(8),u16(21),u32(idx)])
    const body = concat([u32(0),u32(1),u16(cut),u32(1),cell])
    return setRect(control('TB',65+body.length-2,65,body),9,[10,10,110,70])
  }
  const a = tx([15,20,30,35]), b = tx([70,20,100,35])
  function grid(records) {
    const buf=fixture({records:[records,[]],count:0}),s=readSections(buf)
    return prepareLayout(buf,s).groups.get(7).map(c=>c.grid)
  }
  assert.equal(grid([a,table(1),b])[1].cells[0].control,2)
  assert.equal(grid([a,table(0),b])[1].cells[0].control,undefined)
  assert.equal(grid([a,table(1,120),b])[1],undefined)
  const duplicate=grid([a,table(1),b,table(1)])
  assert.ok([duplicate[1],duplicate[3]].every(g => g.cells[0].control === undefined))
})

test('composite button action references must fit a complete typed phase table and match TG; preserve repeated phases', () => {
  const payload = concat([u16(1),Buffer.of(9),u16(6),u32(0),u32(42),Buffer.alloc(10)])
  const stage = op => concat([u32(1),u32(1),u32(1),u16(op),u16(10),u32(23),payload])
  const acts = concat([u16(2),stage(101),stage(100),u32(0)])
  const cb=control('CB',35+acts.length-2,35,acts)
  const broken=Buffer.from(cb),unknown=Buffer.from(cb)
  broken.writeUInt32LE(3,broken.length-4)
  unknown.writeUInt16LE(11,51)
  const typed=control('MV',115,15,payload.subarray(2))
  const wrong=control('MV',116,15,payload.subarray(2))
  const s=readSections(fixture({records:[[cb,broken,unknown,typed,wrong],[]],count:0}))
  const [ok,bad,version,mv,other]=s.controls
  assert.deepEqual(ok.tagRefs.map(r=>[r.index,r.phase,r.opcode]),[[0,0,101],[0,1,100]])
  assert.ok(!bad.tagRefs && !version.tagRefs && !other.tagRefs)
  assert.equal(mv.tagRefs[0].index,0)
})

test('graphics require a unique full counted pool; unsafe or unrecognized frames have no embedded image', () => {
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1kAAAAASUVORK5CYII=','base64')
  const pool = (type,bytes) => concat([ascii('GL'),u16(1),ascii('BE'),u16(1),ascii(type),u32(0),u32(bytes.length),bytes,ascii('sl')])
  const gp=setRect(control('GP',27,17,u16(0)),7,[0,0,16,16])
  const base=fixture({records:[[gp],[]],count:0})
  const read=prefix=>{const buf=concat([prefix,base]);return prepareLayout(buf,readSections(buf))}
  assert.match(read(pool('PN',png)).images[0],/^data:image\/png;base64,/)
  assert.equal(read(pool('VG',ascii('<svg/>'))).images[0],undefined)
  assert.equal(read(concat([pool('PN',png),pool('PN',png)])).graphicCount,null)
  assert.equal(read(pool('PN',png).subarray(0,-3)).graphicCount,null)
})

test('retain all authored image states, including passive SVG and GIF', () => {
  const svg=ascii('<?xml-stylesheet href="original.css"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0L8 8"/></svg>')
  const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')
  const entry=(t,b)=>concat([ascii(t),u32(0),u32(b.length),b])
  const pool=concat([ascii('GL'),u16(1),ascii('BE'),u16(3),entry('VG',svg),entry('GF',gif),entry('VG',ascii('<svg/>')),ascii('sl')])
  const [states]=readGraphics(pool)
  assert.equal(states.length,3)
  const normalized=Buffer.from(states[0].split(',')[1],'base64').toString()
  assert.match(normalized,/<path d=/)
  assert.ok(!normalized.includes('stylesheet'))
  assert.match(states[1],/^data:image\/gif;base64,/)
  assert.equal(states[2],null)
})

test('typed condition-window and line records preserve source anchors, endpoints and source target', () => {
  const wc=setRect(control('WC',54,37,u16(23)),8,[-12,40,60,90])
  wc[39]=8
  const dw=setRect(control('DW',61,15,Buffer.of(0)),7,[88,76,88,10])
  const bad=Buffer.from(wc);bad[39]=1
  const buf=fixture({records:[[wc,dw,bad],[]]})
  const cs=prepareLayout(buf,readSections(buf)).groups.get(7)
  assert.deepEqual(cs[0].conditionWindow,{target:23,off:cs[0].off+37,anchor:[-12,40]})
  assert.deepEqual(cs[1].box,[88,10,89,76])
  assert.deepEqual(cs[1].drawing.line,[88,76,88,10])
  assert.equal(cs[2].conditionWindow,undefined)
})
