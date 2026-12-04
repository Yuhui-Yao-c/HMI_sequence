// Embedded in the offline viewer. All state below belongs to this browser tab.
const demoHistory = [], demoPopups = []
let demoMenu = null
const canPlay = w => w?.width > 0 && w?.height > 0
const mainWindow = () => winMap.get(demoHistory.at(-1))
const topWindow = () => winMap.get(demoPopups.at(-1)) || mainWindow()
const caption = c => states(c.h).find(r => r[0] === 0)?.[1]?.replace(/\s+/g,' ').trim()

function showDemo(id) {
  const start = [id,current,...data.windows.map(w => w.id)].find(i => canPlay(winMap.get(i)))
  if (start === undefined) return
  $('inspectPanel').hidden = true
  $('demoPanel').hidden = false
  for (const tab of ['winTab','tagTab','demoTab']) $(tab).classList.toggle('active',tab === 'demoTab')
  if (!$('demoStart').options.length) {
    for (const w of data.windows.filter(canPlay)) $('demoStart').add(new Option(winName(w.id),w.id))
    const ids = document.body.dataset.demoExamples.split(',').filter(Boolean).map(Number)
    for (const i of ids.filter(i => canPlay(winMap.get(i)))) {
      button($('demoExamples'),winMap.get(i).name || '#'+i,() => resetDemo(i))
      $('demoExamples').hidden = false
    }
  }
  resetDemo(start)
}

function resetDemo(id) {
  demoHistory.splice(0,demoHistory.length,id)
  demoPopups.length = 0
  demoMenu = null
  $('demoStart').value = id
  renderDemo()
}

function demoBack() {
  if (demoMenu) demoMenu = null
  else if (demoPopups.length) demoPopups.pop()
  else if (demoHistory.length > 1) demoHistory.pop()
  renderDemo()
}

function closePopup() {
  if (!demoPopups.length) {
    $('demoStatus').textContent = '当前没有已打开的弹窗。'
    return
  }
  demoMenu = null
  demoPopups.pop()
  renderDemo()
}

function performAction(action) {
  const {kind,target} = action
  if (kind === '关闭窗口') { closePopup(); return }
  if (kind === '返回上页') {
    if (demoHistory.length < 2) { $('demoStatus').textContent = '此起点没有上一页。'; return }
    demoMenu = null
    demoPopups.length = 0
    demoHistory.pop()
    renderDemo()
    return
  }
  if (!canPlay(winMap.get(target))) {
    $('demoStatus').textContent = '目标窗口缺少已核实的画布尺寸。'
    return
  }
  if (kind === '同址条件显示' || kind === '条件窗口预览') {
    demoMenu = demoMenu?.target === target ? null : action
    renderDemo(demoMenu ? '当前为条件成立时的窗口预览。' : '')
  } else if (kind === '弹出窗口') {
    demoMenu = null
    if (topWindow().id !== target) demoPopups.push(target)
    renderDemo('弹窗按工程尺寸居中展示。')
  } else if (kind === '切换窗口' || kind === '组合键切页') {
    demoMenu = null
    demoPopups.length = 0
    if (mainWindow().id !== target) demoHistory.push(target)
    renderDemo()
  }
}

function showBindings(owner,c) {
  const bindings = c.tags.map(i => {
    const u = data.uses[i].find(u => u.w === owner && u.c === c.n)
    return data.tags[i]+(u ? '（'+modeName(u.mode)+'）' : '')
  })
  $('demoStatus').textContent = (caption(c) || c.t+' #'+c.n)+' · '+bindings.join('、')
}

function activateRegion(entries) {
  const {owner,c} = entries[0]
  const preview = $('sampleMode').checked
  if (preview && entries.length === 1) { editSample(owner,c); return }
  if (!preview && entries.length === 1 && !c.nav?.length) { showBindings(owner,c); return }
  if (!preview && entries.length === 1 && c.nav.length === 1) { performAction(c.nav[0]); return }
  const choices = $('demoChoices'), dialog = $('demoDialog')
  choices.replaceChildren()
  $('demoReason').textContent = entries.length > 1 ? '同一位置有多个控件，请选择要预览的记录' : '此按钮有多条窗口动作，请选择一条预览'
  function option(label,action) { button(choices,label,() => { dialog.close(); action() }) }
  for (const {owner,c} of entries) {
    const suffix = '（#'+owner+' 控件 '+c.n+'）'
    if (preview) { option((caption(c) || c.t)+suffix,() => editSample(owner,c)); continue }
    if (c.nav?.length) for (const a of c.nav) {
      option(a.kind+(a.target == null ? '' : ' · '+winName(a.target))+suffix,() => performAction(a))
    } else option((caption(c) || '查看绑定')+suffix,() => showBindings(owner,c))
  }
  dialog.showModal()
}

function drawHit(view,w,entries) {
  const {owner,c} = entries[0]
  const [l,t,r,b] = c.b
  const x = Math.max(0,l), y = Math.max(0,t), width = Math.min(r,w.width)-x, height = Math.min(b,w.height)-y
  if (width <= 0 || height <= 0) return
  const label = caption(c) || c.nav?.map(a => a.kind+(a.target == null ? '' : ' '+winName(a.target))).join(' / ') || c.t+' #'+c.n
  const hit = svg('rect',{x,y,width,height,class:'demo-hit',tabindex:0,role:'button','aria-label':label,'data-owner':owner,'data-control':c.n},view)
  svg('title',{},hit).textContent = label
  hit.onclick = () => activateRegion(entries)
  hit.onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hit.onclick() }
  }
}

function demoSurface(view,w,active) {
  const layers = windowLayers(w)
  const graphics = svg('g',{'aria-hidden':'true','pointer-events':'none'},view)
  drawWindow(graphics,w,layers,false)
  if (commonWindow && !layers.includes(commonWindow) && w.width===commonWindow.width && w.height===commonWindow.height) {
    for (const c of commonWindow.controls) if (c.gate!=null && c.b && samples.has(commonWindow.id+'/'+c.n)) controlDrawing(graphics,commonWindow.id,c,false)
  }
  if (!active) return
  // Put actual actions over passive text, images and table cells at the same coordinates.
  const regions = new Map()
  for (const layer of layers) {
    for (const c of layer.controls) {
      if (!c.b) continue
      const usable = $('sampleMode').checked ? canSample(c) : c.nav?.length || (['TS','CB'].includes(c.t) && c.tags?.length)
      if (!usable) continue
      const key = c.b.join(',')
      if (!regions.has(key)) regions.set(key,[])
      regions.get(key).push({owner:layer.id,c})
    }
  }
  for (const entries of regions.values()) drawHit(view,w,entries)
}

function insetWindow(parent,host,w,at,kind) {
  const scale = Math.min(1,host.width/w.width,host.height/w.height)
  const width = w.width*scale, height = w.height*scale
  const x = at?.[0] ?? (host.width-width)/2, y = at?.[1] ?? (host.height-height)/2
  const child = svg('svg',{x,y,width,height,viewBox:[0,0,w.width,w.height].join(' '),overflow:'hidden',
    'data-window':w.id,'data-layer':kind,role:'group','aria-label':winName(w.id)},parent)
  // An inset covers the buttons underneath even where it has no clickable control.
  svg('rect',{width:w.width,height:w.height,fill:'#fff','pointer-events':'all'},child)
  return child
}

function renderDemo(message = '') {
  const w = mainWindow(), active = topWindow(), board = $('demoBoard')
  $('demoBack').disabled = !demoMenu && !demoPopups.length && demoHistory.length < 2
  $('demoClose').hidden = !demoPopups.length
  $('demoChoices').replaceChildren()
  $('demoTitle').textContent = [winName(w.id),...demoPopups.map(winName),...(demoMenu?[winName(demoMenu.target)]:[])].join(' › ')
  $('demoStatus').textContent = message
  projectNotice(demoMenu ? winMap.get(demoMenu.target) : active)
  board.replaceChildren()
  board.style.setProperty('--screen-width',w.width+'px')
  board.style.setProperty('--screen-fit',(76*w.width/w.height)+'vh')
  const view = svg('svg',{width:w.width,height:w.height,viewBox:[0,0,w.width,w.height].join(' '),'data-window':w.id,'data-layer':'page',role:'group','aria-label':winName(w.id)},board)
  demoSurface(view,w,!demoPopups.length)
  let front = view
  for (const [i,id] of demoPopups.entries()) {
    svg('rect',{width:w.width,height:w.height,fill:'#183b4477','pointer-events':'all'},view)
    const popup = winMap.get(id)
    front = insetWindow(view,w,popup,null,'popup')
    demoSurface(front,popup,i === demoPopups.length-1)
  }
  if (demoMenu) {
    const menu = winMap.get(demoMenu.target)
    demoSurface(insetWindow(front,active,menu,demoMenu.anchor,'menu'),menu,true)
  }
  $('demoTitle').focus({preventScroll:true})
}

$('demoTab').onclick = () => { if ($('demoPanel').hidden) showDemo(current) }
$('demoStart').onchange = e => resetDemo(Number(e.target.value))
$('demoBack').onclick = demoBack
$('demoClose').onclick = closePopup
$('demoCancel').onclick = () => $('demoDialog').close()
$('demoMarks').onchange = e => $('demoBoard').classList.toggle('marked',e.target.checked)
$('demoZoom').onchange = e => $('demoBoard').classList.toggle('zoom',e.target.checked)
document.addEventListener('keydown',e => {
  if (e.key === 'Escape' && !$('demoPanel').hidden && !document.querySelector('dialog[open]') && (demoMenu || demoPopups.length)) { e.preventDefault(); demoBack() }
})
