import { readFileSync } from 'node:fs'
import { projectFonts } from './ebpro-fonts.mjs'
import { prepareLayout } from './ebpro-layout.mjs'
import { buildVariables, evidenceNames } from './ebpro-variables.mjs'

const hex = value => value == null ? '' : '0x' + value.toString(16).toUpperCase()
const chinese = /[\u3400-\u9fff]/
export function inspectionFiles(buf, sections, objects, name, encodeTsv, inputFile) {
  function tsv(header, rows) {
    for (const row of rows) row.length = header.length
    return encodeTsv(header, rows)
  }
  const layout = prepareLayout(buf,sections)
  const fonts = projectFonts(inputFile)
  const { tags, uses, labels, points } = buildVariables(sections,layout,objects)
  const names = sections.names || new Map(), { groups, windows } = layout
  const named = id => names.get(id)?.name || ''
  const directory = [...new Set([...names.keys(), ...windows.keys()])]
  const all = sections.controls
  const counts = {
    namedWindows:sections.names?.size ?? null, runtimeWindows:sections.runtime?.windows.size ?? null,
    layoutWindows:sections.runtime ? [...groups.values()].filter(cs => cs.some(c => c.box)).length : null,
    positionedControls:sections.runtime ? all.filter(c => c.box).length : null,
    tableCells:sections.runtime ? all.reduce((n,c) => n+(c.grid?.cells.filter(cell => cell.control !== undefined).length || 0),0) : null,
    graphicResources:layout.graphicCount, embeddedGraphics:Object.keys(layout.images).length,
    graphicFrames:layout.graphicStates, embeddedFrames:layout.decodedStates, projectFonts:fonts.length,
    conditionalWindowRecords:sections.runtime ? all.filter(c => c.conditionWindow).length : null,
    conditionalTextRecords:sections.runtime ? all.filter(c => c.displayCondition).length : null,
    tags:sections.tags?.entries.length ?? null, referencedTags:null, namedWindowTags:null, eventOnlyTags:null,
    directChineseTags:null, comboChineseTags:null, additionalChineseTags:null, adjacentChineseTags:null, fixedLinks:null, conditionalLinks:null,
    pointEntries:null, distinctPointCodes:null, uniquelyMatchedPointTags:null,
  }
  if (sections.runtime && sections.handles) {
    counts.pointEntries = points.length
    counts.distinctPointCodes = new Set(points.map(p => p.code)).size
    counts.uniquelyMatchedPointTags = sections.tags ? new Set(points.filter(p => p.tags.length === 1).map(p => p.tags[0])).size : null
  }
  if (sections.tags && sections.runtime) {
    counts.referencedTags = uses.filter(us => us.length).length
    counts.namedWindowTags = sections.names ? uses.filter(us => us.some(u => u.mode !== 'event' && names.has(u.w))).length : null
    counts.eventOnlyTags = uses.filter(us => us.length && us.every(u => u.mode === 'event')).length
    if (sections.handles) {
      const withChinese = (...modes) => uses.filter(us => us.some(u => modes.includes(u.mode) && labels.get(u.h)?.some(r => chinese.test(r.text)))).length
      counts.directChineseTags = withChinese('direct','combo')
      counts.comboChineseTags = withChinese('combo')
      counts.additionalChineseTags = withChinese('auxiliary')
      counts.adjacentChineseTags = withChinese('lamp')
    }
  }
  const links = all.flatMap(c => (c.navigation || []).map(n => ({c,n})))
  if (sections.runtime) {
    counts.fixedLinks = links.filter(({n}) => n.target !== undefined && n.kind !== '同址条件显示').length
    counts.conditionalLinks = links.filter(({n}) => n.kind === '同址条件显示').length
  }
  const files = new Map()
  files.set('18-窗口布局.tsv',tsv(['窗口编号','窗口名称','画布宽','画布高','底层窗口（WI顺序）','控件序号','控件类型','记录偏移','左','上','右','下','图形索引（已嵌入）','表格列边界（相对）','表格行边界（相对）','单元格内控件（行,列,序号）'],
    directory.flatMap(id => {
      const w = windows.get(id), base = [id,named(id),w?.width,w?.height,w?.underlays.join(',')]
      const cs = groups.get(id) || []
      return cs.length ? cs.map(c => [...base,c.ordinal,c.type,hex(c.off),...(c.box || ['','','','']),c.graphic,
        c.grid?.xs.join(','),c.grid?.ys.join(','),c.grid?.cells.filter(x => x.control !== undefined).map(x => [x.row,x.col,x.control].join(',')).join('|')]) : [base]
    })))
  const rows = []
  for (const tag of tags) {
    const base = [tag.index,tag.name,hex(tag.off)]
    if (!uses[tag.index].length) rows.push([...base,'','','','','','',sections.runtime ? evidenceNames.unused : '窗口记录不可用'])
    for (const u of uses[tag.index]) {
      const c = groups.get(u.w)[u.c]
      const binding = [...base,u.w,named(u.w),u.c,c.type,hex(c.off),u.fields.join(','),evidenceNames[u.mode],u.source,u.h]
      const recs = labels.get(u.h)
      const actions = u.actions?.map(a => [a.field,a.phase,a.opcode].join(',')).join('|')
      if (recs) for (const r of recs) rows.push([...binding,r.state,r.text,hex(r.at),u.table,actions])
      else rows.push([...binding,'','','',u.table,actions])
    }
  }
  files.set('19-变量文字索引.tsv',tsv(['首组索引','PLC标签','标签名称偏移','窗口编号','窗口名称','绑定控件序号','类型','控件偏移','绑定字段相对偏移','依据','文字控件序号','文字句柄','状态','原文','文字偏移','表格控件序号','动作地址字段,阶段,操作码'],rows))
  files.set('20-窗口跳转.tsv',tsv(['来源窗口','来源名称','按钮序号','类型','控件偏移','行为','目标窗口','目标名称','动作字段偏移','组合键阶段','条件控件偏移','条件目标字段偏移'],
    links.map(({c,n}) => [c.windowId,named(c.windowId),c.ordinal,c.type,hex(c.off),n.kind,n.target,named(n.target),hex(n.off),n.phase,hex(n.conditionOff),hex(n.targetOff)])))
  files.set('21-点表.tsv',tsv(['I/O点号','点位文字','点表窗口','窗口名称','显示控件序号','文字句柄','状态','行首偏移','匹配情况','候选首组索引','首组PLC标签'],
    points.map(p => [p.code,p.text,p.w,named(p.w),p.c,p.handle,p.state,hex(p.off),['仅点表','唯一对应'][p.tags.length] || '同点号多标签',p.tags.join(','),p.tags.map(i => tags[i].name).join('|')])))
  const usedHandles = new Set(all.filter(c => c.textHandle !== undefined).map(c => c.textHandle))
  const model = {
    name, counts, modes:evidenceNames, tags:tags.map(t => t.name), uses, points,
    events:sections.events?.map(e => [e.handle,e.controlOff,e.windowId]) ?? null,
    labels:Object.fromEntries([...labels].filter(([h]) => usedHandles.has(h)).map(([h,recs]) =>
      [h,recs.map(r => [r.state,r.text,r.at,r.h,...(sections.handles ? [
        r.x,r.y,r.w,buf[r.at-8],buf[r.at-9],buf.toString('hex',r.at-13,r.at-10)] : [])])])),
    windows:directory.map(id => {
      const w = windows.get(id)
      return { id, name:named(id), width:w?.width, height:w?.height, background:w?.background, underlays:w?.underlays || [],
        controls:(groups.get(id) || []).map(c => ({ n:c.ordinal,t:c.type,o:c.off,b:c.box,g:c.graphic,draw:c.drawing,
          h:c.textUse === 'display' ? c.textHandle : undefined,
          tags:c.tagRefs ? [...new Set(c.tagRefs.map(r => r.index))] : undefined,
          grid:c.grid && [c.grid.xs,c.grid.ys,c.grid.cells.filter(cell => cell.control !== undefined).map(cell => cell.control)], nav:c.navigation,cond:c.conditionWindow,gate:c.displayCondition?.field })) }
    }), images:layout.images, frameImages:layout.frameImages,
  }
  const template = readFileSync(new URL('./ebpro-viewer.html',import.meta.url),'utf8')
  const demo = readFileSync(new URL('./ebpro-demo.js',import.meta.url),'utf8')
  const project = readFileSync(new URL('./ebpro-project.js',import.meta.url),'utf8')
  const html = template.replace('/*__DEMO_SCRIPT__*/',() => demo+'\n'+project)
    .replace('/*__FONT_STYLES__*/',() => fonts.map(f => f.css).join('\n'))
    .replace('/*__PROJECT_DATA__*/null',() => JSON.stringify(model).replace(/</g,'\\u003c'))
  files.set('窗口与变量.html',html)
  files.set('HMI全工程.html',html.replace('data-full-project="0"','data-full-project="1"')
    .replace('<title>HMI 窗口与变量</title>','<title>HMI 整机复原</title>'))
  return { files, counts }
}
