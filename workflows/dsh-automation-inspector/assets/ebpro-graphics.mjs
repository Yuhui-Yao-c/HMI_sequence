// The GL section ends at the next counted section. Resource IDs and state ordinals
// are the indices in this pool, including frames whose format is not supported.
const elements = new Set('svg g defs path rect ellipse circle polygon polyline line linearGradient radialGradient stop clipPath filter feFlood feOffset feGaussianBlur feColorMatrix feBlend image'.split(' '))
const attributes = new Set('baseProfile height id overflow version viewBox width x y class gradientUnits x1 x2 y1 y2 offset d fill cx cy r rx ry fill-opacity gradientTransform stop-color stop-opacity stroke stroke-width stroke-opacity points filterUnits color-interpolation-filters flood-opacity result in type values dy dx stdDeviation mode in2 filter transform clip-path fill-rule data-name xml:space'.split(' '))
const paint = new Set('fill stroke fill-opacity stroke-opacity stroke-width stop-color stop-opacity opacity fill-rule mix-blend-mode'.split(' '))
const png = Buffer.from([137,80,78,71,13,10,26,10])

function vector(bytes) {
  // Accept only passive drawing markup, and discard authoring-tool stylesheets.
  // Rebuild the attributes. URL paints can only reference a definition in this image.
  const source = bytes.toString('utf8').replace(/^\uFEFF/,'').replace(/<\?xml(?:-stylesheet)?\s[^?]*\?>|<!--[\s\S]*?-->/g,'').trim()
  const tokens = /\s*(<\/?[\w:]+(?:\s[^<>]*?)?\s*\/?>)/gy
  const attr = /\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy
  const stack = [], output = []
  let position = 0, root = false
  while (position < source.length) {
    tokens.lastIndex = position
    const match = tokens.exec(source)
    if (!match) return null
    position = tokens.lastIndex
    const tag = match[1], name = /^<\/?([\w:]+)/.exec(tag)[1]
    if (!elements.has(name)) return null
    if (tag.startsWith('</')) {
      if (stack.pop() !== name || tag !== '</'+name+'>') return null
      output.push(tag)
      continue
    }
    if (!stack.length && (root || name !== 'svg')) return null
    root = true
    let pos = 1 + name.length
    const attrs = new Map()
    while (pos < tag.length) {
      attr.lastIndex = pos
      const m = attr.exec(tag)
      if (!m) break
      pos = attr.lastIndex
      const key = m[1]
      let v = m[2] ?? m[3]
      if (attrs.has(key)) return null
      if (key === 'xmlns' || key === 'xmlns:xlink') {
        if (v !== (key === 'xmlns' ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xlink')) return null
      } else if (key === 'href' || key === 'xlink:href') {
        if (!/^#[\w.-]+$/.test(v)) {
          if (name !== 'image' || !/^data:(?:image|img)\/png;base64,[A-Za-z0-9+/=\s]+$/.test(v)) return null
          const body = Buffer.from(v.slice(v.indexOf(',')+1),'base64')
          if (!body.subarray(0,8).equals(png)) return null
          v = 'data:image/png;base64,'+body.toString('base64')
        }
      } else if (key === 'style') {
        if (!v.split(';').every(item => !item.trim() || (paint.has(item.split(':')[0].trim()) && /^[\w-]+\s*:\s*(?:[\w#.%-]+|url\(#[\w.-]+\))\s*$/.test(item.trim())))) return null
      } else if (!attributes.has(key) || !/^[\p{L}\p{N}_\s.,+#%()-]*$/u.test(v) || (/url\s*\(/i.test(v) && !/^url\(#[\w.-]+\)$/.test(v))) return null
      attrs.set(key,v)
    }
    const end = tag.slice(pos).trim()
    if (end !== '>' && end !== '/>') return null
    if (name === 'svg' && (!attrs.has('viewBox') || attrs.get('xmlns') !== 'http://www.w3.org/2000/svg')) return null
    output.push('<'+name+Array.from(attrs,([k,v]) => ' '+k+'="'+v+'"').join('')+end)
    if (end === '>') stack.push(name)
  }
  return root && !stack.length ? Buffer.from(output.join('')) : null
}

function frame(type,bytes) {
  let mime
  if (type === 'PN' && bytes.length >= 24 && bytes.subarray(0,8).equals(png)) mime = 'image/png'
  if (type === 'BP' && bytes.length >= 26 && bytes.toString('ascii',0,2) === 'BM' && bytes.readUInt32LE(2) === bytes.length) mime = 'image/bmp'
  if (type === 'GF' && bytes.length >= 14 && ['GIF89a','GIF87a'].includes(bytes.toString('ascii',0,6)) && bytes.at(-1) === 0x3b) mime = 'image/gif'
  if (type === 'VG') { bytes = vector(bytes); if (bytes) mime = 'image/svg+xml' }
  return mime ? 'data:'+mime+';base64,'+bytes.toString('base64') : null
}

function poolAt(buf,start) {
  const count = buf.readUInt16LE(start+2), groups = []
  let p = start+4
  for (let i=0; i<count; i++) {
    if (p+4 > buf.length || buf.toString('latin1',p,p+2) !== 'BE') return null
    const countStates = buf.readUInt16LE(p+2), states = []
    p += 4
    for (let j=0; j<countStates; j++) {
      if (p+10 > buf.length || buf.readUInt32LE(p+2) !== 0) return null
      const type = buf.toString('latin1',p,p+2), end = p+10+buf.readUInt32LE(p+6)
      if (!['PN','BP','GF','VG'].includes(type) || end > buf.length) return null
      states.push([type,p+10,end])
      p = end
    }
    groups.push(states)
  }
  return buf.toString('latin1',p,p+2) === 'sl' ? groups : null
}

export function readGraphics(buf) {
  let pool = null
  for (let p=buf.indexOf('GL'); p>=0; p=buf.indexOf('GL',p+2)) {
    if (buf.toString('latin1',p+4,p+6) !== 'BE') continue
    const candidate = poolAt(buf,p)
    if (!candidate) continue
    if (pool) return null
    pool = candidate
  }
  return pool?.map(states => states.map(([type,from,to]) => frame(type,buf.subarray(from,to)))) ?? null
}
