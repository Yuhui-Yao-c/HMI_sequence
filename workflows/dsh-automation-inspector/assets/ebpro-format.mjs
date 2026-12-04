// Counted binary sections of EasyBuilder Pro compiled projects.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const HA = Buffer.from('HA')
const eventHeader = Buffer.from('EVENT_LOG\0\x01', 'latin1')
const category = /\bCat\.\s*(\d+)\s*\/\s*\[([^\]]+)\]/i

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function starts(buf, pos, bytes) {
  return pos >= 0 && buf.subarray(pos, pos + bytes.length).equals(bytes)
}

function marker(buf, name) {
  const pos = buf.indexOf(name)
  if (pos >= 0) check(buf.indexOf(name, pos + 1) < 0, '段标记不唯一')
  return pos
}

function text(buf, pos, length, end) {
  check(pos + length <= end, '文本越过记录边界')
  return utf8.decode(buf.subarray(pos, pos + length))
}

function readNames(buf) {
  const base = marker(buf, 'WINAME')
  if (base < 0) return null
  const count = buf.readUInt16LE(base + 6)
  let p = base + 8
  const end = p + count * 62
  check(end <= buf.length, '窗口目录截断')
  const next = buf.indexOf('LABE_LIB', p)
  if (next >= 0) check(end === next, '声明窗口数与后续文字库边界不一致')
  const names = new Map()
  for (let i = 0; i < count; i++, p += 62) {
    const id = buf.readUInt16LE(p)
    const field = buf.subarray(p + 2, p + 62)
    const nul = field.indexOf(0)
    const name = utf8.decode(nul < 0 ? field : field.subarray(0, nul))
    check(!names.has(id), '窗口编号重复')
    names.set(id, { id, name, off: p })
  }
  return names
}

function readLibrary(buf) {
  const base = marker(buf, 'LABE_LIB')
  if (base < 0) return null
  const count = buf.readUInt16LE(base + 8)
  let p = base + 10
  const next = buf.indexOf('ENHANCEDTAGS_L32', p)
  const end = next < 0 ? buf.length : next
  const library = []
  for (let i = 0; i < count; i++) {
    check(p + 3 <= end, '文字库条目头截断')
    const off = p
    const [n, a, b] = buf.subarray(p, p + 3)
    p += 3
    const name = text(buf, p, n, end)
    const s1 = text(buf, p + n, a, end)
    const s2 = text(buf, p + n + a, b, end)
    library.push({ name, s1, s2, off })
    p += n + a + b
  }
  if (next >= 0) check(p === next, '声明条数与文字库结束位置不一致')
  return library
}

function readTags(buf) {
  const base = marker(buf, 'TAG_DATA')
  if (base < 0) return null
  check(buf.readUInt16LE(base + 8) > 0 && buf.toString('ascii', base + 10, base + 12) === 'TG', '未知 TG 布局')
  const end = base + 16 + buf.readUInt32LE(base + 12)
  check(end <= buf.length && base + 25 <= end, 'TG 区段长度无效')
  const device = buf[base + 16]
  const count = buf.readUInt32LE(base + 21)
  let p = base + 25
  check(count <= Math.floor((end - p) / 11), '标签条数超出区段')
  const entries = []
  for (let index = 0; index < count; index++) {
    check(p + 2 <= end, '标签记录截断')
    const len = buf.readUInt16LE(p)
    const off = p + 2
    p = off + len
    check(len > 0 && p + 9 <= end, '标签字段越界')
    const name = text(buf, off, len, end)
    check(!/[\x00-\x1f]/.test(name), '标签名含控制字符')
    entries.push({ index, name, off, typeCode: buf.readUInt32LE(p) })
    p += 9
  }
  return { device, entries }
}

function readWindows(buf) {
  let base = -1
  for (let p = buf.indexOf('WINDOW'); p >= 0; p = buf.indexOf('WINDOW', p + 6)) {
    if (p + 12 > buf.length) continue
    const count = buf.readUInt16LE(p + 10)
    const validStart = count ? buf.toString('latin1', p + 12, p + 14) === 'WI'
      : buf.readUInt32LE(p + 6) === 0 && buf.toString('latin1', p + 12, p + 18) === 'HANDLE'
    if (!validStart) continue
    check(base < 0, 'WINDOW 区段不唯一')
    base = p
  }
  if (base < 0) return null
  let p = base + 12
  const end = p + buf.readUInt32LE(base + 6)
  const count = buf.readUInt16LE(base + 10)
  check(end <= buf.length, 'WINDOW 区段截断')
  const windows = new Map()
  const controls = []
  for (let i = 0; i < count; i++) {
    check(p + 20 <= end && buf.toString('ascii', p, p + 2) === 'WI', '窗口头或长度无效')
    const id = buf.readUInt16LE(p + 2)
    const controlCount = buf.readUInt16LE(p + 8)
    check(!windows.has(id), '运行窗口编号重复')
    windows.set(id, { id, off: p, width: buf.readUInt16LE(p + 4), height: buf.readUInt16LE(p + 6), controlCount })
    p += 20
    for (let ordinal = 0; ordinal < controlCount; ordinal++) {
      check(p + 4 <= end, '控件头截断')
      const type = buf.toString('latin1', p, p + 2)
      const size = buf.readUInt16LE(p + 2)
      check(/^[A-Za-z]{2}$/.test(type) && size >= 2 && p + 2 + size <= end, '控件记录越界或类型无效')
      controls.push({ windowId: id, ordinal, type, off: p, size })
      p += 2 + size
    }
  }
  check(p === end, '窗口数、控件数与区段末尾不一致')
  return { windows, controls, end }
}

function readHandles(buf, runtime, eventAt) {
  const base = runtime && buf.toString('ascii', runtime.end, runtime.end + 6) === 'HANDLE'
    ? runtime.end : marker(buf, 'HANDLE')
  if (base < 0) return null
  const count = buf.readUInt16LE(base + 6)
  const hasEnd = eventAt >= 4 && buf.toString('ascii', eventAt - 4, eventAt - 2) === 'ME' &&
    buf.readUInt16LE(eventAt - 2) === 9
  const end = hasEnd ? eventAt - 4 : buf.length
  let p = base + 8
  const handles = []
  for (let index = 0; index < count; index++) {
    check(p + 5 <= end && starts(buf, p, HA), '句柄索引失去记录边界')
    const off = p, kind = buf[p + 2], states = buf.readUInt16LE(p + 3)
    const recs = []
    p += 5
    if (kind === 4 || kind === 20) {
      for (let state = 0; state < states; state++) {
        check(p + 21 <= end, '文本状态头截断')
        const length = buf.readUInt16LE(p + 14)
        const at = p + 21
        check(at + length < end && buf[at + length] === 0, '文本长度或结尾无效')
        recs.push({ state, x: buf.readUInt16LE(p), y: buf.readUInt16LE(p + 2),
          w: buf.readUInt16LE(p + 4), h: buf.readUInt16LE(p + 6), lang: buf[p + 12],
          text: text(buf, at, length, end), at })
        p = at + length + 1
      }
    } else {
      // Fixed-width, non-text resources. Skip their bodies without interpreting them.
      const stride = { 1: 4, 7: 8, 23: 40 }[kind]
      check(stride !== undefined, '未知句柄类型 ' + kind)
      p += states * stride
    }
    check(p >= off + 5 && p <= end, '句柄越界')
    handles.push({ index, kind, states, type: (kind << 8) | (states & 255), off, recs })
  }
  if (hasEnd) check(p === end || (p + 1 === end && buf[p] === 0), '句柄区段末尾不一致')
  return handles
}

// Offsets within counted control records, including the two-byte type.
// An address must match both the TG group and the type of the indexed tag.
const addressFields = { NE: [19, 82], BL: [15, 36], TS: [15, 36, 57], WL: [15, 75], EL: [28] }

// Field offsets start at the two-byte control type. Sizes are the values in
// the record's length field (the total on disk is two bytes larger).
const textLayouts = {
  TS: { sizes: [99], field: 93 },
  FK: { sizes: [79, 83, 91], field: 71 },
  BL: { sizes: [69], field: 65 },
  MS: { sizes: [145], field: 95 },
  WL: { sizes: [77, 161], field: 71 },
  SW: { sizes: [137], field: 115 },
  OL: { sizes: [179], field: 102 },
  MV: { sizes: [115], field: 76 },
  FS: { sizes: [13], field: 13 },
  EL: { sizes: [233], field: 113 },
}

export function textHandleField(buf, { type, size, off }) {
  if (type === 'TX') return 15 // All supported TX variants share this prefix.
  if (type === 'CB') {
    // The tail is variable. The long prefix contains a 21-byte address field.
    // Only the two confirmed prefix forms and their tested size bounds apply.
    if (size >= 55 && buf[off + 17] === 0) return 24
    if (size >= 98 && buf[off + 17] === 2 && buf.readUInt16LE(off + 18) === 6) return 45
    return null
  }
  const layout = textLayouts[type]
  return layout?.sizes.includes(size) ? layout.field : null
}

// Each CB action has a length. No byte search or partial decoding after an invalid tail.
function comboActions(buf, c) {
  const anchor = textHandleField(buf, c)
  if (anchor === null) return null
  const flag = buf[c.off + anchor + 2], end = c.off + c.size + 2
  if (flag !== 0 && flag !== 1) return null
  let p = c.off + anchor + (flag ? 33 : 11)
  if (p + 2 > end) return null
  const phases = buf.readUInt16LE(p), actions = []
  if (phases < 1 || phases > 3) return null
  p += 2
  function readCount(minSize) {
    if (p + 4 > end) return -1
    const n = buf.readUInt32LE(p)
    p += 4
    return n * minSize <= end - p ? n : -1
  }
  for (let phase = 0; phase < phases; phase++) {
    const runs = readCount(4)
    if (runs < 0) return null
    for (let run = 0; run < runs; run++) {
      const groups = readCount(4)
      if (groups < 0) return null
      for (let group = 0; group < groups; group++) {
        const count = readCount(8)
        if (count < 0) return null
        for (let i = 0; i < count; i++) {
          if (p + 8 > end) return null
          const opcode = buf.readUInt16LE(p), version = buf.readUInt16LE(p + 2), n = buf.readUInt32LE(p + 4)
          p += 8
          if (version !== 10 || p + n > end) return null
          if (opcode === 300 && n === 5 && buf[p] === 1 && buf.readUInt16LE(p + 1) === 0) {
            actions.push({ kind:'组合键切页', target:buf.readUInt16LE(p+3), off:p+3, phase })
          } else if ([100,101,102].includes(opcode) && n === 23 && buf.readUInt16LE(p) === 1) {
            actions.push({ opcode, off:p+2, phase })
          }
          p += n
        }
      }
    }
  }
  return p + 4 <= end && p + 4 + buf.readUInt32LE(p) === end ? actions : null
}

// Only these tested fixed record variants contain the additional address slots.
const extraAddressLayouts = {
  MS: { sizes:[145], fields:[15,36] }, MV: { sizes:[115], fields:[15] },
  SW: { sizes:[137], fields:[15] }, OL: { sizes:[179], fields:[15,36] },
  BG: { sizes:[185], fields:[15] }, AE: { sizes:[133,134,135,136], fields:[19,61] },
  WC: { sizes:[41,42,53,54], fields:[16] },
}

function readTagRef(buf, tags, ctrl, field, action) {
  if (field + 11 > ctrl.size + 2) return
  const p = ctrl.off + field
  if (buf[p] !== tags.device || buf.readUInt16LE(p + 1) !== 6) return
  const index = buf.readUInt32LE(p + 3), tag = tags.entries[index]
  if (!tag || tag.typeCode !== buf.readUInt32LE(p + 7)) return
  ctrl.tagRefs ??= []
  ctrl.tagRefs.push({ field, off:p + 3, index, ...action })
}

function resolveControls(buf, controls, handles, tags) {
  for (const ctrl of controls) {
    const { type, off, size } = ctrl
    const ref = textHandleField(buf, ctrl)
    if (handles && ref !== null && ref + 2 <= size + 2) {
      const index = buf.readUInt16LE(off + ref)
      const handle = handles[index]
      if (index !== 0xffff && handle && (handle.kind === 4 || handle.kind === 20)) {
        ctrl.textHandle = index
        ctrl.textRefOff = off + ref
        ctrl.textUse = type === 'EL' ? 'event' : 'display'
      }
    }
    if (type === 'CB') {
      const actions = comboActions(buf,ctrl)
      if (actions) ctrl.comboActions = actions
    }
    if (type === 'TX' && size === 41 && buf.readUInt32LE(off+17) === 2 &&
        [3,11].includes(buf[off+21]) && ['000400','020600'].includes(buf.toString('hex',off+22,off+25))) {
      ctrl.displayCondition = {field:22}
      if (tags) readTagRef(buf,tags,ctrl,22)
    }
    if (!tags) continue
    const layout = extraAddressLayouts[type]
    const fields = layout?.sizes.includes(size) ? layout.fields : addressFields[type] || []
    for (const field of fields) readTagRef(buf,tags,ctrl,field)
    if (type === 'CB' && ref === 45) readTagRef(buf,tags,ctrl,17)
    for (const a of ctrl.comboActions || []) {
      if (a.opcode !== undefined) readTagRef(buf,tags,ctrl,a.off-off,{ opcode:a.opcode, phase:a.phase })
    }
  }
}

export function readSections(buf) {
  const warnings = []
  function read(name, fn) {
    try { return fn() } catch (error) {
      warnings.push(name + '：' + error.message)
      return null
    }
  }
  const names = read('WINAME', () => readNames(buf))
  const library = read('LABE_LIB', () => readLibrary(buf))
  const tags = read('TAG_DATA', () => readTags(buf))
  const runtime = read('WINDOW', () => readWindows(buf))
  const eventAt = read('EVENT_LOG', () => marker(buf, eventHeader)) ?? -1
  const declared = read('EVENT_LOG', () => {
    if (eventAt < 0) return null
    const p = eventAt + eventHeader.length
    const count = buf.readUInt32LE(p)
    check(buf.toString('ascii', p + 4, p + 12) === 'DATA_LOG', '事件计数边界不符')
    return count
  })
  const handles = read('HANDLE', () => readHandles(buf, runtime, eventAt))
  const controls = runtime?.controls || []
  resolveControls(buf, controls, handles, tags)
  const entries = controls.filter(c => c.type === 'EL')
  const verified = runtime !== null && handles !== null && entries.length === declared &&
    entries.every(c => c.textHandle !== undefined)
  if (declared !== null && !verified) warnings.push('EVENT_LOG 声明数与可核对的 EL 引用未对齐，事件候选单独导出。')
  const events = verified ? entries.map(c => ({ controlOff: c.off, textRefOff: c.textRefOff,
    handle: c.textHandle, off: handles[c.textHandle].off, windowId: c.windowId })) : null
  return { names, library, tags, runtime, handles, declared, events, eventSource: verified ? 'EL+EVENT_LOG' : 'unverified', controls, warnings }
}

export function alarmFields(value) {
  const number = /^\s*(\d+)\s*[-－]/.exec(value)
  const classification = category.exec(value)
  return [number?.[1] || '', classification?.[1] || '', classification?.[2] || '']
}
