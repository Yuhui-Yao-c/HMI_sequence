// Coordinates are signed window-local edges. The text resource contains font metrics.
import { textHandleField } from './ebpro-format.mjs'
import { readGraphics } from './ebpro-graphics.mjs'

const sizes = {
  TX: [15, 26, 41, 45], TS: [99], FK: [79, 83, 91], BL: [69],
  WL: [77, 98, 161], DW: [57], GP: [27],
  MS: [145], MV: [115], SW: [137], OL: [179], ED: [141, 164, 485, 499, 500],
  AE: [133, 134, 135, 136], BG: [185], SP: [18],
  NE: [265, 266, 267, 268, 274, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 286, 287, 289, 302, 305],
}
const extendedBoxes = { BK:[[21],9], YS:[[57],9], DC:[[38],9], MT:[[157],9], QR:[[43],9], CE:[[101],9], ap:[[204],11], WP:[[42],8], WC:[[41,42,53,54],8] }
const graphicFields = { GP: 17, FK: 69, TS: 91, BL: 63, WL: 69, MV: 74, SW: 113, MS: 93, OL: 100 }
function edges(buf, pos) {
  const rect = [0,2,4,6].map(i => buf.readInt16LE(pos + i))
  return rect[2] > rect[0] && rect[3] > rect[1] ? rect : null
}

function readGrid(buf, c, rect) {
  const end = c.off + c.size + 2
  let p = c.off + 65
  function divisions(length) {
    if (p + 4 > end) return null
    const count = buf.readUInt32LE(p)
    p += 4
    if (p + count * 2 > end) return null
    const arr = [0]
    for (let i = 0; i < count; i++, p += 2) {
      const edge = buf.readUInt16LE(p)
      if (edge <= arr.at(-1) || edge >= length) return null
      arr.push(edge)
    }
    return [...arr, length]
  }
  const ys = divisions(rect[3] - rect[1])
  if (!ys) return null
  const xs = divisions(rect[2] - rect[0])
  if (!xs || p + 4 > end) return null
  const count = buf.readUInt32LE(p)
  p += 4
  if (p + 22 * count !== end) return null
  const cells = []
  for (let i = 0; i < count; i++, p += 22) {
    const col = buf.readUInt16LE(p), row = buf.readUInt16LE(p + 2)
    const colSpan = buf.readUInt16LE(p + 4), rowSpan = buf.readUInt16LE(p + 6)
    if (!rowSpan || !colSpan || row + rowSpan >= ys.length || col + colSpan >= xs.length) return null
    const type = {21:'TX',30:'NE'}[buf.readUInt16LE(p + 16)]
    if (type) cells.push({ col, row, colSpan, rowSpan, type, index: buf.readUInt32LE(p + 18), off: p })
  }
  return { xs, ys, cells }
}

function linkCells(table, byType, owners) {
  const { xs, ys, cells } = table.grid
  const [left, top] = table.box
  for (const cell of cells) {
    const target = byType.get(cell.type)?.[cell.index]
    if (!target?.box) continue
    const [l,t,r,b] = target.box
    const x = (l+r)/2-left, y = (t+b)/2-top
    if (x < xs[cell.col] || x >= xs[cell.col+cell.colSpan] || y < ys[cell.row] || y >= ys[cell.row+cell.rowSpan]) continue
    if (owners.has(target)) {
      delete owners.get(target).control
    } else {
      cell.control = target.ordinal
      owners.set(target,cell)
    }
  }
}

function navigation(buf, records, known) {
  const conditions = new Map()
  for (const c of records) {
    if (c.type !== 'WC' || c.size !== 41 || buf[c.off+39] !== 8 || buf.toString('hex',c.off+16,c.off+20) !== '000400ff') continue
    const address = buf.toString('hex',c.off+16,c.off+37)
    const target = buf.readUInt16LE(c.off+37)
    const anchor = edges(buf,c.off+8)?.slice(0,2)
    conditions.set(address, conditions.has(address) ? null : { target, conditionOff:c.off, targetOff:c.off+37, anchor })
  }
  for (const c of records) {
    if (c.type === 'FK' && sizes.FK.includes(c.size)) {
      const action = buf[c.off+59], kind = ['切换窗口','返回上页','弹出窗口','关闭窗口'][action]
      if (action === 8) { c.keyInput = true; continue }
      if (!kind) continue
      if (action === 0 || action === 2) {
        const target = buf.readUInt16LE(c.off+60)
        if (known.has(target)) c.navigation = [{ kind, target, off:c.off+60 }]
      } else c.navigation = [{ kind, off:c.off+59 }]
    } else if (c.type === 'CB') {
      if (!c.comboActions) continue
      const actions = c.comboActions
      const links = []
      for (const a of actions) {
        if (a.target !== undefined) { if (known.has(a.target)) links.push(a); continue }
        if (a.opcode !== 102) continue
        const wc = conditions.get(buf.toString('hex',a.off,a.off+21))
        if (wc && known.has(wc.target)) links.push({ kind:'同址条件显示', off:a.off, phase:a.phase, ...wc })
      }
      if (links.length) c.navigation = links
    }
  }
}

export function prepareLayout(buf, sections) {
  const windows = sections.runtime?.windows || new Map()
  const groups = new Map(), pool = windows.size ? readGraphics(buf) : null
  const images = {}, frameImages = {}
  for (const [id,states] of (pool || []).entries()) {
    if (states[0]) images[id] = states[0]
    if (states.length > 1) frameImages[id] = states.slice(1)
  }
  for (const w of windows.values()) {
    w.underlays = [10,12,14].map(i => buf.readUInt16LE(w.off+i)).filter(id => id !== 0 && id !== w.id && windows.has(id))
    groups.set(w.id, [])
  }
  for (const c of sections.controls) {
    groups.get(c.windowId).push(c)
    if (c.type === 'WA' && c.size === 38 && buf[c.off+28] === 0) {
      windows.get(c.windowId).background = buf.toString('hex',c.off+25,c.off+28)
    }
    if (c.type === 'DW' && [57,61].includes(c.size) && buf[c.off+15] === 0) {
      const points = [7,9,11,13].map(i => buf.readInt16LE(c.off+i))
      const [x,y,r,b] = points
      c.drawing = {line:points,stroke:buf.toString('hex',c.off+19,c.off+22),width:Math.max(1,buf[c.off+18])}
      c.box = [Math.min(x,r),Math.min(y,b),Math.max(x,r)+(x===r?1:0),Math.max(y,b)+(y===b?1:0)]
    } else if (c.type === 'TB' && c.size >= 75) {
      const rect = edges(buf, c.off + 9)
      const grid = rect && readGrid(buf, c, rect)
      if (grid) { c.box = rect; c.grid = grid }
    } else {
      let field = sizes[c.type]?.includes(c.size) ? 7 : null
      if (extendedBoxes[c.type]?.[0].includes(c.size)) field = extendedBoxes[c.type][1]
      if (c.type === 'CB' && textHandleField(buf,c) !== null) field = 9
      if (c.type === 'OV' && c.size === 263 && buf[c.off+6] === 255 && buf.readUInt16LE(c.off+7) === 2) field = 9
      const rect = field !== null ? edges(buf, c.off + field) : null
      if (rect) c.box = rect
    }
    if (c.type === 'DW' && c.size === 57 && c.box && buf[c.off+15] === 1) {
      c.drawing = {stroke:buf.toString('hex',c.off+19,c.off+22),width:buf[c.off+18],
        fill:buf.toString('hex',c.off+27,c.off+30),transparency:buf[c.off+16]}
    }
    if (c.type === 'WC' && c.box && buf[c.off+39] === 8) {
      const target = buf.readUInt16LE(c.off+37)
      if (windows.has(target)) c.conditionWindow = {target,off:c.off+37,anchor:c.box.slice(0,2)}
    }
    if (!c.box || !pool) continue
    let field = graphicFields[c.type]
    if (c.type === 'CB') {
      const handle = textHandleField(buf,c)
      if (handle !== null) field = handle-5
    }
    if (field === undefined || field+2 > c.size+2) continue
    const index = buf.readUInt16LE(c.off+field)
    if (pool[index]?.some(Boolean)) c.graphic = index
  }
  for (const list of groups.values()) {
    const byType = new Map()
    for (const c of list) {
      if (!byType.has(c.type)) byType.set(c.type, [])
      byType.get(c.type).push(c)
    }
    const cellOwners = new Map()
    for (const c of byType.get('TB') || []) if (c.grid) linkCells(c, byType, cellOwners)
    navigation(buf, list, windows)
  }
  return { windows, groups, images, frameImages, graphicCount:pool?.length ?? null,
    graphicStates:pool?.reduce((n,states) => n+states.length,0) ?? null,
    decodedStates:pool?.reduce((n,states) => n+states.filter(Boolean).length,0) ?? null }
}
