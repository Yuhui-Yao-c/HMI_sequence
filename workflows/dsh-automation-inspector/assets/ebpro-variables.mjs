// Keep TG identity (including index zero), control ownership and text provenance separate.
const cjk = /[\u3400-\u9fff]/
const pointLine = /^\s*([XY]\d{6})(?!\d)\s*(\S.*)$/u
function tagPoint(name) {
  const m = /(?:^|\.)([XY])\[(\d{1,2}),\s*(\d{1,2}),\s*(\d{1,2})\]$/u.exec(name)
  return m ? m[1] + m.slice(2).map(n => n.padStart(2,'0')).join('') : null
}

export const evidenceNames = {
  direct:'同控件原文', shared:'多个主字段共用控件文字', auxiliary:'附加字段共用控件文字', lamp:'右侧相邻文字（推定）',
  combo:'组合键动作字段', condition:'窗口条件字段', displayCondition:'文字显示条件字段',
  pointText:'同一表格行及点号', pointList:'点表承载控件', event:'事件引用', binding:'仅有控件绑定',
  auxBinding:'仅有附加字段绑定', unused:'未见已支持字段引用',
}

function pointLines(recs) {
  const rows = []
  for (const r of recs) {
    let offset = r.at
    for (const line of r.text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed) {
        const m = pointLine.exec(trimmed)
        if (!m) return null
        rows.push({ code:m[1], text:m[2].trim(), state:r.state, off:offset })
      }
      offset += Buffer.byteLength(line) + 1
    }
  }
  return new Set(rows.map(r => r.code)).size >= 2 ? rows : null
}

function onlyText(c, labels) {
  if (c.type !== 'TX' || !c.box) return null
  const recs = labels.get(c.textHandle)
  if (recs?.length !== 1 || recs[0].state !== 0) return null
  return recs[0].text.trim()
}

function lampCaptions(controls, win, labels) {
  const result = new Map(), reverse = new Map()
  const captions = controls.filter(c => {
    const text = onlyText(c,labels)
    return text && cjk.test(text) && text.length <= 28 && !/[\r\n]/.test(text)
  })
  for (const c of controls) {
    if (!['BL','WL'].includes(c.type) || !c.box || labels.has(c.textHandle)) continue
    const [l,t,r,b] = c.box, w = r-l, h = b-t
    if (l < 0 || t < 0 || r > win.width || b > win.height || Math.min(w,h) < 16 ||
        Math.max(w,h) > 80 || Math.max(w,h) > 1.25 * Math.min(w,h)) continue
    const matches = captions.filter(tx => {
      const [x,y,right,bottom] = tx.box
      return x >= r && x-r <= Math.min(w,h)/4 && right <= win.width && y >= 0 && bottom <= win.height &&
        Math.abs(y+bottom-t-b)/2 <= Math.min(bottom-y,h)/4
    })
    for (const tx of matches) reverse.set(tx,(reverse.get(tx) || 0)+1)
    if (matches.length === 1) result.set(c,matches[0])
  }
  for (const [c,tx] of result) if (reverse.get(tx) !== 1 || new Set(c.tagRefs?.map(r => r.index)).size !== 1) result.delete(c)
  return result
}

function pointCaptions(controls, labels, tags) {
  const targets = controls.filter(c => c.box && c.tagRefs?.length)
  const captions = controls.filter(c => pointLine.test(onlyText(c,labels) || ''))
  const matches = new Map(), duplicates = new Set()
  for (const frame of controls) {
    if (!frame.grid || frame.grid.xs.length !== 3 || frame.grid.ys.length !== 2) continue
    const [l,t,r,b] = frame.box, divide = l + frame.grid.xs[1]
    function inColumn(c, x1, x2) {
      const [left,top,right,bottom] = c.box, x = (left+right)/2, y = (top+bottom)/2
      return x >= x1 && x < x2 && y >= t && y < b
    }
    const left = targets.filter(c => inColumn(c,l,divide)), right = captions.filter(c => inColumn(c,divide,r))
    if (left.length !== 1 || right.length !== 1) continue
    const c = left[0], tx = right[0], code = pointLine.exec(onlyText(tx,labels))[1]
    const indices = [...new Set(c.tagRefs.map(r => r.index))].filter(index => tagPoint(tags[index].name) === code)
    if (indices.length !== 1) continue
    if (matches.has(c)) duplicates.add(c)
    matches.set(c,{ source:tx, index:indices[0], table:frame.ordinal })
  }
  for (const c of duplicates) matches.delete(c)
  return matches
}

export function buildVariables(sections, layout, objects) {
  const tags = sections.tags?.entries || [], uses = tags.map(() => []), labels = new Map()
  for (const o of objects) if (o.handle !== null) labels.set(o.handle,o.recs)
  const tagCodes = new Map()
  for (const tag of tags) {
    const code = tagPoint(tag.name)
    if (!code) continue
    if (!tagCodes.has(code)) tagCodes.set(code, [])
    tagCodes.get(code).push(tag.index)
  }
  const points = [], carrier = new Set(), cache = new Map()
  for (const c of sections.controls) {
    if (c.type !== 'WL' || c.textUse !== 'display' || !labels.has(c.textHandle)) continue
    if (!cache.has(c.textHandle)) cache.set(c.textHandle,pointLines(labels.get(c.textHandle)))
    const rows = cache.get(c.textHandle)
    if (!rows) continue
    carrier.add(c)
    for (const row of rows) points.push({ ...row, w:c.windowId, c:c.ordinal, handle:c.textHandle, tags:tagCodes.get(row.code) || [] })
  }
  for (const [id, controls] of layout.groups) {
    const lamps = lampCaptions(controls,layout.windows.get(id),labels)
    const pointLabels = pointCaptions(controls,labels,tags)
    for (const c of controls) {
      const byIndex = new Map()
      for (const ref of c.tagRefs || []) {
        if (!byIndex.has(ref.index)) byIndex.set(ref.index, [])
        byIndex.get(ref.index).push(ref.field)
      }
      const auxiliary = f => ({TS:57,NE:82,MS:36,OL:36,AE:61,CB:17}[c.type] === f)
      const primaryCount = [...byIndex.values()].filter(fields => fields.some(f => !auxiliary(f))).length
      for (const [index,fields] of byIndex) {
        const extra = fields.every(auxiliary)
        let mode = extra ? 'auxBinding' : 'binding', source
        const point = pointLabels.get(c)
        const actions = c.tagRefs.filter(r => r.index === index && r.opcode !== undefined)
        if (c.type === 'EL') { mode = 'event'; source = c }
        else if (c.type === 'WC') mode = 'condition'
        else if (c.displayCondition) { mode = 'displayCondition'; source = c }
        else if (actions.length) { mode = 'combo'; if (c.textUse === 'display') source = c }
        else if (carrier.has(c)) mode = 'pointList'
        else if (c.textUse === 'display' && labels.has(c.textHandle)) {
          mode = extra ? 'auxiliary' : primaryCount > 1 ? 'shared' : 'direct'
          source = c
        }
        else if (!extra && point?.index === index) { mode = 'pointText'; source = point.source }
        else if (!extra && lamps.has(c)) { mode = 'lamp'; source = lamps.get(c) }
        const use = { w:id, c:c.ordinal, fields, mode }
        if (actions.length) use.actions = actions.map(r => ({field:r.field, opcode:r.opcode, phase:r.phase}))
        if (source && labels.has(source.textHandle)) { use.source = source.ordinal; use.h = source.textHandle }
        if (mode === 'pointText') use.table = point.table
        uses[index].push(use)
      }
    }
  }
  return { tags, uses, labels, points }
}
