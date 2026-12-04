// EasyBuilder Pro compiled projects. Decode counted sections and retain the
// title/text scanner for older layouts without a verified resource directory.
import { createHash } from 'node:crypto'
import { mt8000Project, compiledInDirectory, companion } from './ebpro-input.mjs'
import { readSections, alarmFields } from './ebpro-format.mjs'
import { inspectionFiles } from './ebpro-inspection.mjs'
import fs from 'node:fs'
import path from 'node:path'

const TYPES = new Set([0x1410, 0x1408, 0x0402, 0x0401])
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/
const CJK = /[\u4e00-\u9fff]/
const LATIN = /[A-Za-z]{2,}/

const argv = process.argv.slice(2)
const flags = { exob: '' }
const pos = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--exob') flags.exob = argv[++i] || ''
  else pos.push(argv[i])
}
if (!pos[0]) {
  console.error('用法: node ebpro-decode.mjs <工程.emtp | 编译产物.exob | mt8000/project | 工程目录> [输出目录] [--exob 路径]')
  process.exit(2)
}

function fail(msg) { console.error(msg); process.exit(3) }

/** 输入 → { exob, emtp }：.emtp/.目录 自动找同目录同名 .exob */
function resolveInputs(arg, exobArg) {
  const abs = path.resolve(arg)
  if (!fs.existsSync(abs)) fail(`路径不存在: ${arg}`)
  if (fs.statSync(abs).isDirectory()) {
    if (exobArg) return { exob: path.resolve(exobArg), emtp: '' }
    const raw = mt8000Project(abs)
    if (raw) return { exob: raw, emtp: '' }
    const exob = compiledInDirectory(abs)
    if (!exob) fail(`目录里没有 .exob 编译产物：${abs}\n先在 EasyBuilder Pro 里编译（F7）再跑。`)
    return { exob, emtp: companion(exob, '.emtp') || '' }
  }
  const low = abs.toLowerCase()
  if (low.endsWith('.emtp')) {
    if (exobArg) return { exob: path.resolve(exobArg), emtp: abs }
    const exob = companion(abs, '.exob')
    if (!exob) fail(`找不到与 ${arg} 同名的 .exob，请提供编译产物。`)
    return { exob, emtp: abs }
  }
  if (low.endsWith('.exob')) return { exob: abs, emtp: companion(abs, '.emtp') || '' }
  if (mt8000Project(abs)) return { exob: abs, emtp: '' }
  fail(`不认的输入：${arg}（要 .emtp 工程、.exob 编译产物或工程目录）`)
}

/** 工程本体头部：FF FE FF + 1 字节长 + UTF-16LE 的版本串（其余压缩+加密） */
function emtpMeta(p) {
  if (!p || !fs.existsSync(p)) return null
  const d = fs.readFileSync(p).subarray(0, 64)
  const i = d.indexOf(Buffer.from([0xff, 0xfe, 0xff]))
  const meta = { path: p, size: fs.statSync(p).size, mtime: fmtTime(fs.statSync(p).mtime) }
  if (i >= 0 && i + 4 <= d.length) {
    const len = d[i + 3]
    meta.version = d.subarray(i + 4, i + 4 + len * 2).toString('utf16le')
  }
  return meta
}

/** 记录流：21 字节头 + 文本 + 0x00 */
function parseRecords(buf, start, limit) {
  let p = start
  const out = []
  while (p + 21 <= limit) {
    const x = buf.readUInt16LE(p)
    const y = buf.readUInt16LE(p + 2)
    const w = buf.readUInt16LE(p + 4)
    const h = buf.readUInt16LE(p + 6)
    const lang = buf[p + 12]
    const len = buf.readUInt32LE(p + 14)
    const tsp = p + 21
    if (len === 0) { out.push({ x, y, w, h, lang, text: '', at: tsp }); p = tsp; continue }
    if (len > 400 || tsp + len >= limit) break
    const text = buf.subarray(tsp, tsp + len).toString('utf8')
    if (buf[tsp + len] !== 0) break
    out.push({ x, y, w, h, lang, text, at: tsp })
    p = tsp + len + 1
  }
  return { recs: out, next: p }
}

/** 对象：'HA' + 2 字节类型码 + 记录 */
function parseObjects(buf) {
  const out = []
  let p = 0
  while (true) {
    const j = buf.indexOf(Buffer.from('HA'), p)
    if (j < 0 || j + 4 > buf.length) break
    const ty = (buf[j + 2] << 8) | buf[j + 3]
    if (!TYPES.has(ty)) { p = j + 1; continue }
    const { recs, next } = parseRecords(buf, j + 5, Math.min(j + 6000, buf.length))
    if (recs.length) { out.push({ off: j, type: ty, recs }); p = next } else p = j + 1
  }
  return out
}

/** 能当文字用的记录：有字、无控制字符、语言槽 0..23（文件里夹着另一种 24 字节结构，会解出 NUL 串） */
const usable = (r) => {
  const t = r.text.trim()
  return t !== '' && !CTRL.test(t) && r.lang >= 0 && r.lang <= 23
}

const fmtTime = (d) => {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const hex = (n) => n == null ? '' : '0x' + n.toString(16).toUpperCase()
const code = (t) => '0x' + t.toString(16).toUpperCase().padStart(4, '0')
const md = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>')

function tsv(header, rows) {
  function field(value) {
    const s = String(value ?? '').replace(/\\/g, '\\\\').replace(/\t/g, '\\t')
      .replace(/\r/g, '\\r').replace(/\n/g, '\\n')
    return s.includes('"') ? '"' + s.replace(/"/g, '""') + '"' : s
  }
  return [header, ...rows].map(r => r.map(field).join('\t')).join('\n') + '\n'
}

function languages(objects) {
  const cjk = new Map(), latin = new Map(), distribution = {}
  for (const o of objects) for (const r of o.recs) {
    distribution[r.lang] = (distribution[r.lang] || 0) + 1
    const counts = CJK.test(r.text) ? cjk : LATIN.test(r.text) ? latin : null
    if (counts) counts.set(r.lang, (counts.get(r.lang) || 0) + 1)
  }
  const pick = m => [...m].sort((a,b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null
  return { source: pick(cjk), target: pick(latin), distribution }
}

function collect(buf, sections) {
  const { names, runtime, handles, controls, events } = sections
  const eventOffsets = new Set((events || []).map(e => e.off))
  const owners = new Map()
  for (const c of controls) {
    if (c.textUse !== 'display') continue
    if (!owners.has(c.textHandle)) owners.set(c.textHandle, { windows: new Set(), types: new Set() })
    const owner = owners.get(c.textHandle)
    owner.windows.add(c.windowId)
    owner.types.add(c.type)
  }

  const objects = []
  for (const item of handles || parseObjects(buf)) {
    let recs = handles ? item.recs.filter(r => r.text.trim() && !CTRL.test(r.text)) : item.recs.filter(usable)
    if (!handles) {
      const seen = new Set()
      recs = recs.filter(r => {
        const key = JSON.stringify([r.lang, r.text.trim()])
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }
    if (!recs.length) continue
    const owner = owners.get(item.index)
    const windowIds = owner ? [...owner.windows] : []
    const role = eventOffsets.has(item.off) ? 'event'
      : events === null && item.type === 0x0401 ? 'event-candidate' : 'text'
    objects.push({ off: item.off, type: item.type, handle: item.index ?? null,
      handleKind: item.kind ?? null, windowIds, screen: windowIds.map(id => names?.get(id)?.name || '#' + id).join('、'),
      screenSource: owner ? [...owner.types].sort().join('+') : undefined,
      role, recs })
  }
  const lang = languages(objects)
  let screens
  if (names || runtime) {
    screens = [...(names || runtime.windows).values()].map(row => {
      const wi = runtime?.windows.get(row.id)
      return { id: row.id, name: row.name ?? '', off: row.off, source: names ? 'WINAME' : 'WINDOW',
        runtimeOff: wi?.off ?? null, width: wi?.width ?? null, height: wi?.height ?? null,
        controlCount: wi?.controlCount ?? null, textObjects: 0 }
    })
    const byId = new Map(screens.map(s => [s.id, s]))
    for (const o of objects) for (const id of o.windowIds) {
      const screen = byId.get(id)
      if (screen) screen.textObjects++
    }
  } else {
    // The legacy heuristic only applies outside the structural window directory.
    screens = []
    let previous = null
    for (const o of objects) {
      if (o.type === 0x1408 && o.recs.some(r => r.w >= 150 && r.h >= 35)) {
        const title = o.recs.find(r => r.lang === lang.source) || o.recs[0]
        previous = { id: null, name: title.text.trim(), off: o.off, source: 'title-heuristic', textObjects: 0 }
        screens.push(previous)
      }
      if (previous && o.role === 'text') {
        o.screen = previous.name
        o.screenSource = 'title-heuristic'
        previous.textObjects++
      }
    }
  }
  return { screens, objects, lang }
}

// All files are prepared before replacing a previous run. Serialize publishers
// using the same output directory and restore prior files if a rename fails.
function publish(outDir, files) {
  fs.mkdirSync(outDir, { recursive: true })
  const stage = fs.mkdtempSync(path.join(outDir, '.ebpro-'))
  const lock = path.join(outDir, '.ebpro-publish')
  const previous = [], published = []
  let locked = false
  try {
    for (const [name, value] of files) fs.writeFileSync(path.join(stage, name), value)
    fs.mkdirSync(lock)
    locked = true
    for (const [name] of files) {
      const dest = path.join(outDir, name)
      if (fs.existsSync(dest)) {
        if (!fs.lstatSync(dest).isFile()) throw Error('输出路径不是常规文件：' + dest)
        fs.renameSync(dest, path.join(stage, name + '.old'))
        previous.push(name)
      }
      fs.renameSync(path.join(stage, name), dest)
      published.push(dest)
    }
  } catch (error) {
    for (const dest of published) fs.unlinkSync(dest)
    for (const name of previous) fs.renameSync(path.join(stage, name + '.old'), path.join(outDir, name))
    throw error
  } finally {
    if (locked) fs.rmdirSync(lock)
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

function main() {
  const { exob, emtp } = resolveInputs(pos[0], flags.exob)
  const name = path.basename(emtp || exob, path.extname(emtp || exob))
  const outDir = path.resolve(pos[1] || path.join(process.cwd(), '解码归档', name, 'HMI解码'))
  const buf = fs.readFileSync(exob)
  const sections = readSections(buf)
  const { controls, runtime, warnings } = sections
  const { screens, objects, lang } = collect(buf, sections)
  if (!objects.length && !sections.names && !sections.library && !sections.tags && !runtime) {
    fail('未能读取受支持的威纶通数据段。' + warnings.join(' / '))
  }

  const tags = sections.tags?.entries || []
  const library = sections.library || []
  const events = sections.events || []
  const byOff = new Map(objects.map(o => [o.off, o]))
  const candidates = objects.filter(o => o.role === 'event-candidate')
  const texts = objects.filter(o => o.role === 'text' || o.windowIds.length || o.screenSource)
  const bindings = controls.flatMap(c => (c.tagRefs || []).map(r => [
    c.windowId, sections.names?.get(c.windowId)?.name, c.type, hex(c.off), r.field, hex(r.off),
    r.index, tags[r.index].name, hex(tags[r.index].off), hex(tags[r.index].typeCode),
  ]))
  const counts = { screens: sections.names || runtime || screens.length ? screens.length : null,
    screenTextObjects: texts.filter(o => o.windowIds.length || o.screenSource).length,
    nonEventTextObjects: sections.events === null ? null : objects.filter(o => o.role === 'text').length,
    textObjects: objects.length, unassignedTextObjects: texts.filter(o => !o.windowIds.length && !o.screenSource).length,
    events: sections.events === null ? null : events.length, eventCandidates: candidates.length,
    library: sections.library?.length ?? null, plcTags: sections.tags?.entries.length ?? null,
    controlRecords: runtime ? controls.length : null, tagBindings: runtime && sections.tags ? bindings.length : null }
  const evidence = { windows: sections.names ? 'WINAME' : runtime ? 'WINDOW' : screens[0]?.source || 'unavailable',
    resources: sections.handles ? 'HANDLE' : 'legacy-scan', events: sections.eventSource,
    screenText: runtime && sections.handles ? 'control-handle' : screens[0]?.source === 'title-heuristic' ? 'title-heuristic' : 'unavailable',
    declaredEvents: sections.declared, tagGroup: sections.tags ? 1 : null, warnings }
  const inspection = inspectionFiles(buf, sections, objects, name, tsv, exob)
  const stat = { source: { exob: { path: exob, size: buf.length, mtime: fmtTime(fs.statSync(exob).mtime),
    sha256: createHash('sha256').update(buf).digest('hex') }, emtp: emtpMeta(emtp) },
    languages: lang, counts, evidence, inspection: inspection.counts, screens, runtimeWindows: [...(runtime?.windows.values() || [])],
    objects, events, library, tags, controls }

  const files = inspection.files
  files.set('10-画面.tsv', tsv(['画面名', '窗口编号', '已关联文字对象数', '记录偏移', '依据', '宽', '高', '窗口记录数'],
    screens.map(s => [s.name, s.id, s.textObjects, hex(s.off), s.source, s.width, s.height, s.controlCount])))
  files.set('11-文字对象.tsv', tsv(['所属画面', '类型码', '语言槽', '文字', '度量x', '度量y', '宽', '高', '对象偏移', '窗口编号', '句柄索引', '状态序号', '文字偏移', '归属依据'],
    texts.flatMap(o => o.recs.map(r => [o.screen, code(o.type), r.lang, r.text, r.x, r.y, r.w, r.h, hex(o.off),
      o.windowIds.join(','), o.handle, r.state, hex(r.at), o.screenSource || '待确认']))))
  files.set('12-报警事件.tsv', tsv(['对象偏移', '语言槽', '文本', '事件记录偏移', '句柄索引', '编号', '分类码', '类别'],
    events.flatMap(e => (byOff.get(e.off)?.recs || [{ text: '' }]).map(r =>
      [hex(e.off), r.lang, r.text, hex(e.controlOff), e.handle, ...alarmFields(r.text)]))))
  files.set('13-文字库.tsv', tsv(['条目名', '状态1', '状态2', '记录偏移'],
    library.map(l => [l.name, l.s1, l.s2, hex(l.off)])))
  files.set('14-PLC标签.tsv', tsv(['首组索引', 'PLC标签', '名称偏移', '类型码'],
    tags.map(t => [t.index, t.name, hex(t.off), hex(t.typeCode)])))
  files.set('15-窗口控件.tsv', tsv(['窗口编号', '画面名', '窗口内序号', '记录类型', '记录偏移', '记录字节数', '文字句柄索引', '句柄引用偏移', '文字对象偏移', '句柄字段相对偏移', '文字用途'],
    controls.map(c => [c.windowId, sections.names?.get(c.windowId)?.name, c.ordinal, c.type, hex(c.off),
      c.size + 2, c.textHandle, hex(c.textRefOff), hex(sections.handles?.[c.textHandle]?.off),
      c.textRefOff === undefined ? '' : c.textRefOff - c.off, { display: '画面', event: '事件' }[c.textUse]])))
  files.set('16-控件标签引用.tsv', tsv(['窗口编号', '画面名', '记录类型', '控件偏移', '字段相对偏移', '标签索引偏移', '首组索引', 'PLC标签', '标签名称偏移', '类型码'], bindings))
  files.set('17-待核对事件.tsv', tsv(['对象偏移', '语言槽', '候选文字'],
    candidates.flatMap(o => o.recs.map(r => [hex(o.off), r.lang, r.text]))))

  const known = n => n ?? '未核实'
  const textLabel = evidence.windows === 'title-heuristic' ? '按标题推定的画面文字对象' : '已关联画面文字对象'
  const scale = '窗口 ' + known(counts.screens) + ' / ' + textLabel + ' ' + counts.screenTextObjects +
    ' / 事件 ' + known(counts.events) + ' / 文字库 ' + known(counts.library) + ' / PLC标签首组 ' + known(counts.plcTags)
  files.set('00-格式说明.md', [
    '# EasyBuilder Pro 编译工程格式说明', '',
    '- WINAME 以窗口编号建表，同名页面分别保留。WINDOW 中每个 WI 给出本窗口的记录数，控件按类型和记录长度遍历。系统窗口可以只有编号。',
    '- HANDLE 按资源序号定位。已验证布局的文本状态由 21 字节头、16 位文本长度对应的 UTF-8 字节和一个零字节组成，空状态也占结束字节。文字度量与语言槽列沿用原始字段含义，语言识别为推测。',
    '- 画面控件按已识别的记录布局读取文字句柄。11 表按非空文字状态列明窗口编号和引用控件类型。一个资源可以出现在多个窗口，15 表按句柄索引逐条列出对应控件、引用偏移和用途。待确认表示缺少已识别的画面控件引用。目录缺失时的标题推定单列标记。',
    '- EL 配置的文本引用与 EVENT_LOG 数量交叉核验。字段缺失、未编号和备用的事件仍按配置计数。缺少可核实的事件边界时，疑似文本单列，结构化统计用 null 表示未知。',
    '- LABE_LIB 按声明条数和三个实际字节长度读取。TAG_DATA 当前导出首个 TG 标签组。控件的已支持地址字段需同时匹配组标识、索引范围与标签类型码。输出基标签和字段偏移，数组元素、读写方向及运行时状态需要另行核对。',
    '- 15 表含窗口属性、事件和界面控件记录。16 表每行对应一个已核实的引用字段，一个控件可以有多行。其余布局可以在 15 表按偏移查找。',
    '- 18 表的坐标来自控件记录，为带符号的窗口内左、上、右、下边界。保留画布外坐标，未知布局留空。底层窗口编号来自 WI。表格内的文字与数值控件同时核对类型内序号、单元格范围和控件中心。',
    '- 19 表以首组标签索引区分变量，保留重复使用、附加字段和全部非空状态。相邻文字限同页指示灯与右侧静态文字互为唯一匹配。同一表格行的 I/O 标签还需点号一致。事件原文和控件共用文字分别标注。',
    '- 20 表区分固定切页、弹窗、同址条件显示及返回、关闭。21 表按点号保留点表原文、状态及行首偏移；首组标签是否唯一匹配单列。窗口与变量.html 可离线打开。',
    '- TSV 每个逻辑记录占一个物理行。字段内反斜线、制表符、回车和换行分别写作 ' +
      ['\\\\', '\\t', '\\r', '\\n'].join('、') + '，引号按双引号规则处理。JSON 保留原文。', '',
  ].join('\n'))
  const report = ['# ' + md(name) + ' · EasyBuilder Pro HMI 解码报告', '',
    '- 文件 ' + md(path.basename(exob)) + '，' + buf.length + ' 字节',
    '- SHA-256 ' + stat.source.exob.sha256,
    '- 规模 ' + scale,
    ...(counts.nonEventTextObjects === null ? [] : ['- 非事件文字对象 ' + counts.nonEventTextObjects +
      ' / 已归属 ' + (counts.nonEventTextObjects - counts.unassignedTextObjects) + ' / 待确认 ' + counts.unassignedTextObjects]),
    '- 窗口记录 ' + known(counts.controlRecords) + ' 条，已核实控件标签引用 ' + known(counts.tagBindings) + ' 处。',
    '- [窗口与变量](窗口与变量.html) 可按窗口选控件，也可从变量或中文定位原窗口。有坐标的控件 ' + known(inspection.counts.positionedControls) + ' 个，具名窗口绑定的不同首组标签 ' + known(inspection.counts.namedWindowTags) + ' 个。',
    '- 固定切页及弹窗动作 ' + known(inspection.counts.fixedLinks) + ' 条，同址条件显示 ' + known(inspection.counts.conditionalLinks) + ' 条。结构明细见 18–21 号表。',
    '- [窗口操作演示](窗口与变量.html#demo) 可在原按钮位置切页、打开和关闭弹窗。设备按钮可查看工程绑定。',
    '- [HMI 整机复原](HMI全工程.html) 可从开机画面或工程目录访问全部窗口、查看窗口关系和报警定义，并按控件预览工程状态与示例数值。',
    '- 事件依据 ' + evidence.events + '，窗口依据 ' + evidence.windows + '。独立文字资源共 ' + objects.length + ' 个。',
  ]
  if (emtp && fs.statSync(emtp).mtimeMs > fs.statSync(exob).mtimeMs + 60000) report.push('- 工程文件比编译产物新，请核对编译版本。')
  for (const warning of warnings) report.push('- 复核项 ' + md(warning))
  report.push('', '## 窗口目录', '', '| 窗口编号 | 名称 | 已关联文字对象 |', '|---:|---|---:|')
  for (const s of screens) report.push('| ' + (s.id ?? '') + ' | ' + md(s.name) + ' | ' + s.textObjects + ' |')
  report.push('', '## 事件文本（前 40 项）', '', '| 对象偏移 | 文本 |', '|---|---|')
  for (const e of events.slice(0, 40)) report.push('| ' + hex(e.off) + ' | ' + md(byOff.get(e.off)?.recs[0]?.text) + ' |')
  report.push('', '## 文字库（前 40 项）', '', '| 条目名 | 状态1 | 状态2 |', '|---|---|---|')
  for (const l of library.slice(0, 40)) report.push('| ' + [l.name, l.s1, l.s2].map(md).join(' | ') + ' |')
  report.push('', '窗口控件见 15-窗口控件.tsv，PLC 基标签及其引用见 14-PLC标签.tsv 和 16-控件标签引用.tsv。', '')
  files.set('HMI解码报告.md', report.join('\n'))
  files.set('08-统计.json', JSON.stringify(stat, null, 1))
  publish(outDir, files)
  console.log('OK ' + name + ' → ' + outDir + '\n' + scale)
}

try { main() } catch (error) { fail(error.message) }
