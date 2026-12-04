// Full-project catalogue and local display previews. PLC addresses are read-only evidence.
const samples = new Map(), layerCache = new Map()
const incoming = new Map(), conditionalTargets = new Set()
const namedWindows = data.windows.filter(w => w.name)
const commonWindow = namedWindows.find(w => w.name === 'Common Window')
let editingSample

function windowLayers(w) {
  if (layerCache.has(w.id)) return layerCache.get(w.id)
  const layers = [], seen = new Set()
  function visit(item) {
    if (!item || seen.has(item.id)) return
    seen.add(item.id)
    for (const id of item.underlays) visit(winMap.get(id))
    layers.push(item)
  }
  visit(w)
  layerCache.set(w.id,layers)
  return layers
}

function addIncoming(id,from,kind) {
  if (!winMap.has(id)) return
  if (!incoming.has(id)) incoming.set(id,new Map())
  const links = incoming.get(id)
  if (!links.has(from)) links.set(from,new Set())
  links.get(from).add(kind)
}
for (const w of data.windows) {
  for (const id of w.underlays) addIncoming(id,w.id,'底层')
  for (const c of w.controls) {
    for (const a of c.nav || []) if (a.target != null) addIncoming(a.target,w.id,a.kind)
    if (c.cond) { conditionalTargets.add(c.cond.target); addIncoming(c.cond.target,w.id,'条件窗口') }
  }
}

function sampleStates(c) {
  const ids = new Set(states(c.h).map(row => row[0]))
  if (c.g != null) {
    if (data.images[c.g]) ids.add(0)
    for (const [i,src] of (data.frameImages[c.g] || []).entries()) if (src) ids.add(i+1)
  }
  return [...ids].sort((a,b) => a-b)
}
function canSample(c) { return c.t === 'NE' || sampleStates(c).some(id => id > 0) }

function editSample(owner,c) {
  const key = owner+'/'+c.n, sample = samples.get(key)
  editingSample = {key,c}
  $('sampleTitle').textContent = (caption(c) || c.t+' #'+c.n)+' · 控件预览'
  $('sampleBinding').textContent = winName(owner)+' / '+c.t+' #'+c.n+((c.tags || []).length ? ' · '+c.tags.map(i => data.tags[i]).join('、') : '')
  $('sampleState').replaceChildren()
  const ids = sampleStates(c)
  for (const id of ids) {
    const label = states(c.h).find(row => row[0] === id)?.[1]?.replace(/\s+/g,' ').slice(0,70)
    $('sampleState').add(new Option('状态 '+id+(label ? ' · '+label : ''),id))
  }
  $('sampleState').value = sample?.state ?? ids[0] ?? ''
  $('sampleStateLabel').hidden = ids.length < 2 && !ids.some(i => i > 0)
  $('sampleValueLabel').hidden = c.t !== 'NE'
  $('sampleValue').value = sample?.value ?? ''
  $('sampleDialog').showModal()
}
function saveSample(clear) {
  const {key,c} = editingSample, field = $('sampleValue')
  if (!clear && c.t === 'NE' && !field.reportValidity()) return
  const value = c.t === 'NE' && field.value !== '' ? field.value : undefined
  const state = Number($('sampleState').value) || 0
  if (clear || (state === 0 && value === undefined)) samples.delete(key)
  else samples.set(key,{state,value})
  $('sampleDialog').close()
  renderDemo()
}

function projectEntry(parent,label,detail,action) {
  const row = button(parent,null,action,'project-entry')
  add(row,'span',label)
  if (detail) add(row,'small',detail)
  return row
}
function openFromDirectory(id) {
  $('projectDialog').close()
  if (canPlay(winMap.get(id))) resetDemo(id)
  else openWindow(id)
}
function listProject() {
  const filter = $('projectFilter').value, query = searchKey($('projectSearch').value), rows = $('projectRows')
  rows.replaceChildren()
  const hits = data.windows.filter(w => {
    if (filter === 'system' ? !!w.name : !w.name) return false
    if (filter === 'base' && !w.underlays.length) return false
    if (filter === 'condition' && !conditionalTargets.has(w.id)) return false
    if (filter === 'noLocal' && w.controls.some(c => c.b)) return false
    return !query || searchKey(winName(w.id)).includes(query)
  })
  $('projectSummary').textContent = hits.length+' 个匹配 · 工程共 '+namedWindows.length+' 个具名窗口，另有 '+(data.windows.length-namedWindows.length)+' 条无名称的运行记录'
  for (const w of hits) {
    const at = w.controls.filter(c => c.b).length
    let detail = !w.name ? '系统记录' : at ? at+' 个本页控件有坐标' : w.underlays.length ? '仅底层有已定位控件' : '本页无已定位控件'
    if (w.width && w.height) detail += ' · '+w.width+' × '+w.height
    projectEntry(rows,winName(w.id),detail,() => openFromDirectory(w.id))
  }
}
function openDirectory() {
  $('projectTitle').textContent = '工程目录'
  $('eventSearch').hidden = true
  $('projectFilters').hidden = false
  listProject()
  $('projectDialog').showModal()
  $('projectSearch').focus()
}
function projectRelations() {
  const w = demoMenu ? winMap.get(demoMenu.target) : topWindow(), rows = $('projectRows')
  $('projectTitle').textContent = winName(w.id)+' · 窗口关系'
  $('projectFilters').hidden = true
  $('eventSearch').hidden = true
  $('projectSummary').textContent = '可查看原控件的目标与定义位置。条件窗口需运行信号触发，此处可手动预览。'
  rows.replaceChildren()
  function group(label) { const box = add(rows,'section'); add(box,'h3',label); return box }
  const layers = windowLayers(w)
  if (layers.length > 1) {
    const box = group('画面使用的底层窗口')
    for (const layer of layers.slice(0,-1)) projectEntry(box,winName(layer.id),'查看原窗口',() => openFromDirectory(layer.id))
  }
  function relationships(layers,heading,common=false) {
    let box
    for (const layer of layers) for (const c of layer.controls) {
      const actions = common ? [] : c.nav || []
      if (!actions.length && !c.cond && c.gate==null) continue
      box ??= group(heading)
      const source = '#'+layer.id+' '+c.t+' #'+c.n
      if (c.gate!=null) {
        const key = layer.id+'/'+c.n, enabled = samples.has(key)
        projectEntry(box,caption(c) || '条件文字',source+' · '+(enabled?'收起文字':'预览条件文字'),() => {
          if (enabled) samples.delete(key); else samples.set(key,{visible:true})
          $('projectDialog').close()
          renderDemo()
        })
      }
      for (const a of actions) {
        const outside = c.b && (c.b[2]<=0 || c.b[3]<=0 || c.b[0]>=w.width || c.b[1]>=w.height)
        const label = (caption(c) || a.kind)+(a.target!=null?' → '+winName(a.target):'')
        const info = a.kind+' · '+source+(!c.b?' · 坐标待核对':outside?' · 画布外':'')
        if (a.target!=null) projectEntry(box,label,info+' · 查看目标页',() => openFromDirectory(a.target))
        else add(box,'p',label+' · '+info,'note')
      }
      if (c.cond) {
        const a = c.cond, binding = (c.tags || []).map(i => data.tags[i]).join('、')
        const nested = !!demoMenu, host = topWindow()
        const outside = !c.b || c.b[2]<=0 || c.b[3]<=0 || c.b[0]>=host.width || c.b[1]>=host.height
        projectEntry(box,winName(a.target),source+(binding?' · '+binding:'')+(nested || outside?' · 独立查看':' · 预览条件成立'),() => {
          if (nested || outside) { openFromDirectory(a.target); return }
          $('projectDialog').close()
          performAction({...a,kind:'条件窗口预览'})
        })
      }
    }
  }
  relationships(layers,'本页和底层控件的去向')
  if (commonWindow && !layers.includes(commonWindow) && w.width===commonWindow.width && w.height===commonWindow.height) relationships([commonWindow],'工程公共窗口的条件记录',true)
  const sources = incoming.get(w.id)
  if (sources?.size) {
    const box = group('哪些窗口引用本页')
    for (const [id,kinds] of sources) projectEntry(box,winName(id),[...kinds].join('、'),() => openFromDirectory(id))
  }
  if (!rows.children.length) hint(rows,'当前工程记录中没有已解析的窗口关系。')
  $('projectDialog').showModal()
}
function projectNotice(w) {
  const notices = []
  if (!w.name) notices.push('此编号为无名称的系统运行记录。')
  else if (!w.controls.some(c => c.b)) notices.push(w.underlays.length?'本页只有窗口属性，画面显示其底层窗口。':'此页有窗口记录，暂未识别可定位的控件。')
  if ($('sampleMode').checked) notices.push('点数值框或多状态控件选择示例，退出值预览可继续操作画面。')
  if (samples.size) notices.push('当前有 '+samples.size+' 个控件使用本地示例值。')
  $('sampleReset').hidden = !samples.size
  $('projectNotice').textContent = notices.join(' ')
}

function listEvents() {
  const query = searchKey($('eventSearch').value), rows = $('projectRows')
  rows.replaceChildren()
  const records = (data.events || []).filter(([h]) => !query || states(h).some(r => searchKey(r[1]).includes(query)))
  $('projectSummary').textContent = (data.events == null ? '此工程未能核实事件目录' : records.length+' 条匹配 / '+data.events.length+' 条工程报警定义')+'。现场活动报警和发生时间需要运行记录。'
  sliceRows(rows,records,([h,off,w]) => {
    const row=add(rows,'div',null,'record')
    for (const msg of new Set(states(h).map(r => r[1]))) add(row,'div',msg,'info')
    add(row,'small','窗口 #'+w+' · 文本句柄 '+h+(off==null?'':' · '+offset(off)))
  },50)
}
$('eventOpen').onclick=() => {
  $('projectTitle').textContent='报警定义'
  $('projectFilters').hidden=true
  $('eventSearch').hidden=false
  listEvents()
  $('projectDialog').showModal()
  $('eventSearch').focus()
}
$('eventSearch').oninput=listEvents

$('projectOpen').onclick=openDirectory
$('projectLinks').onclick=projectRelations
$('projectSearch').oninput=listProject
$('projectFilter').onchange=listProject
$('projectDismiss').onclick=() => $('projectDialog').close()
$('sampleApply').onclick=() => saveSample(false)
$('sampleClear').onclick=() => saveSample(true)
$('sampleCancel').onclick=() => $('sampleDialog').close()
$('sampleReset').onclick=() => { samples.clear(); renderDemo() }
$('sampleMode').onchange=() => renderDemo()
$('projectFull').hidden = !document.fullscreenEnabled
$('projectFull').onclick=async () => {
  try { if (document.fullscreenElement) await document.exitFullscreen(); else await $('demoPanel').requestFullscreen() }
  catch { $('demoStatus').textContent='当前浏览器未开启全屏，可使用放大画面。' }
}
document.addEventListener('fullscreenchange',() => { $('projectFull').textContent=document.fullscreenElement?'退出全屏':'全屏' })
