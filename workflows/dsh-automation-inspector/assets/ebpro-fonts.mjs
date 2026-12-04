import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

function checksum(buf,start,length) {
  let sum=0
  for (let i=0;i<length;i+=4) {
    let word=0
    for (let j=0;j<4;j++) word=word*256+(i+j<length?buf[start+i+j]:0)
    sum=(sum+word)>>>0
  }
  return sum
}

// Some panel fonts set the reserved high bit in simple-glyph flags.
// Decode counted flag runs (OpenType glyf) and update the web copy's sfnt checksums.
// No glyph coordinates or advances are rewritten.
export function webFont(src) {
  if (src.length<12 || src.readUInt32BE()!==0x00010000) return null
  const count=src.readUInt16BE(4), tables=new Map()
  if (12+16*count>src.length) return null
  for (let i=0;i<count;i++) {
    const entry=12+16*i, off=src.readUInt32BE(entry+8), len=src.readUInt32BE(entry+12)
    if (off+len>src.length) return null
    tables.set(src.toString('ascii',entry,entry+4),{entry,off,len})
  }
  const head=tables.get('head'), maxp=tables.get('maxp'), loca=tables.get('loca'), glyf=tables.get('glyf')
  if (!head || head.len<54 || !maxp || maxp.len<6 || !loca || !glyf) return null
  const format=src.readInt16BE(head.off+50), glyphs=src.readUInt16BE(maxp.off+4)
  if (![0,1].includes(format) || (glyphs+1)*(format?4:2)>loca.len) return null
  const offset=i=>format?src.readUInt32BE(loca.off+i*4):src.readUInt16BE(loca.off+i*2)*2
  let out=src
  for(let i=0;i<glyphs;i++){
    const start=glyf.off+offset(i),end=glyf.off+offset(i+1)
    if(start===end)continue
    if(end>glyf.off+glyf.len || start+10>end)return null
    const contours=src.readInt16BE(start)
    if(contours<=0)continue
    const ins=start+10+2*contours
    if(ins+2>end)return null
    const points=src.readUInt16BE(ins-2)+1
    let p=ins+2+src.readUInt16BE(ins),remaining=points
    while(remaining>0){
      if(p>=end)return null
      const flag=src[p]
      if(flag&0x80){
        if(out===src)out=Buffer.from(src)
        out[p]=flag&0x7f
      }
      p++
      if((flag&8) && p>=end)return null
      remaining-=1+((flag&8)?src[p++]:0)
    }
    if(remaining!==0)return null
  }
  if(out!==src){
    out.writeUInt32BE(0,head.off+8)
    for(const t of tables.values())out.writeUInt32BE(checksum(out,t.off,t.len),t.entry+4)
    out.writeUInt32BE((0xb1b0afba-checksum(out,0,out.length))>>>0,head.off+8)
  }
  return out
}

export function projectFonts(file) {
  if (!file || basename(file).toLowerCase()!=='project' || basename(dirname(file)).toLowerCase()!=='mt8000') return []
  const folder=join(dirname(file),'pub','fonts')
  if (!existsSync(folder))return []
  const fonts=[]
  for (const entry of readdirSync(folder,{withFileTypes:true})) {
    const m=/^font(\d{1,3})\.ttf$/i.exec(entry.name)
    if (!m || !entry.isFile())continue
    const bytes=webFont(readFileSync(join(folder,entry.name)))
    if (!bytes)continue
    const id=Number(m[1])
    fonts.push({id,css:'@font-face{font-family:HMI-F'+id+';src:url(data:font/ttf;base64,'+bytes.toString('base64')+') format("truetype");font-display:swap}'})
  }
  return fonts.sort((a,b)=>a.id-b.id)
}
