"""Audit every authored MT8000 window against the decoder records in an offline browser."""
import argparse
import csv
import json
import re
from collections import defaultdict
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def expected_windows(stats):
    names = {w["id"]: w["name"] for w in stats["screens"]}
    windows = {w["id"]: w for w in stats["runtimeWindows"]}
    controls = defaultdict(list)
    for c in stats["controls"]:
        controls[c["windowId"]].append(c)
    for wid, w in windows.items():
        layers, seen = [], set()

        def visit(i):
            if i in seen:
                return
            seen.add(i)
            for child in windows[i]["underlays"]:
                visit(child)
            layers.append(i)

        visit(wid)
        visuals, hits = [], set()
        for layer in layers:
            for c in controls[layer]:
                if "box" not in c:
                    continue
                if c["type"] not in ("WC", "WP") and "displayCondition" not in c:
                    visuals.append(f"{layer}/{c['ordinal']}")
                if c.get("navigation") or (c["type"] in ("CB", "TS") and c.get("tagRefs")):
                    x,y,r,b = c["box"]
                    x,y,r,b = max(x,0),max(y,0),min(r,w["width"]),min(b,w["height"])
                    if x<r and y<b:
                        hits.add((tuple(c["box"]), (x,y,r-x,b-y)))
        yield dict(id=wid, name=names.get(wid,""), width=w["width"], height=w["height"],
                   bases=layers[:-1], own=sum("box" in c for c in controls[wid]),
                   visuals=sorted(visuals), hits=sorted(",".join(map(str,r)) for _,r in hits))


VISIT = """async w => {
  // Open through the same directory entry used with a mouse or keyboard.
  const byId = id => document.getElementById(id)
  byId('projectFilter').value = w.name ? 'named' : 'system'
  byId('projectSearch').value = '#'+w.id
  byId('projectOpen').click()
  const row = [...byId('projectRows').querySelectorAll('button')].find(b => b.firstChild.textContent.startsWith('#'+w.id+' '))
  if (!row) throw Error('Window missing from directory: '+w.id)
  row.click()
  await new Promise(requestAnimationFrame)
  const view = byId('demoBoard').querySelector('svg[data-layer="page"]')
  const hits = [...view.querySelectorAll('.demo-hit')].map(n=>['x','y','width','height'].map(k=>n.getAttribute(k)).join(',')).sort()
  const visuals = [...view.querySelectorAll('[data-visual]')].map(n=>n.dataset.visual).sort()
  const viewport=view.viewBox.baseVal
  return [Number(view.dataset.window),viewport.width,viewport.height,visuals,hits]
}"""


def resources(page, counts):
    result = page.evaluate("""async () => {
      const frames=[...Object.values(data.images),...Object.values(data.frameImages).flat()].filter(Boolean)
      const failed=[]
      for(let n=0;n<frames.length;n+=12){
        await Promise.all(frames.slice(n,n+12).map(async (src,i)=>{
          const img=new Image(); img.src=src
          try { await img.decode(); if(!img.naturalWidth || !img.naturalHeight) failed.push(n+i) }
          catch { failed.push(n+i) }
        }))
      }
      const fonts=await Promise.all([...document.fonts].map(async f=>{await f.load(); return f.status}))
      return [frames.length,failed,fonts]
    }""")
    assert result[0] == counts["graphicFrames"] == counts["embeddedFrames"] and not result[1], result[:2]
    assert result[2] == ["loaded"] * counts["projectFonts"], result[2]
    return result[0], len(result[2])


def check_targets(page, stats):
    """Exercise compiled DOM actions, counting off-canvas definitions separately."""
    windows = {w["id"]:w for w in stats["runtimeWindows"]}
    tasks, outside = [], 0
    for c in stats["controls"]:
        w = windows[c["windowId"]]
        for a in c.get("navigation",[]):
            if "target" not in a:
                continue
            assert a["target"] in windows
            x,y,r,b = c.get("box",[0,0,0,0])
            x,y,r,b = max(0,x),max(0,y),min(w["width"],r),min(w["height"],b)
            if r<=x or b<=y:
                outside+=1
                continue
            tasks.append([w["id"],c["ordinal"],a["kind"],a["target"],[x,y,r-x,b-y]])
    for first in range(0,len(tasks),20):
        page.evaluate("""batch => {
          const $=id=>document.getElementById(id), board=$('demoBoard')
          for (const [source,n,kind,target,rect] of batch) {
            $('demoStart').value=source
            $('demoStart').dispatchEvent(new Event('change'))
            const key=rect.join(',')
            const hit=[...board.querySelectorAll('.demo-hit')].find(el=>['x','y','width','height'].map(k=>el.getAttribute(k)).join(',')===key)
            if(!hit)throw Error('Missing hit '+source+'/'+n)
            hit.dispatchEvent(new MouseEvent('click',{bubbles:true}))
            if($('demoDialog').open){
              const choice=[...$('demoChoices').children].find(b=>b.textContent.startsWith(kind+' · #'+target+' ')&&b.textContent.endsWith('（#'+source+' 控件 '+n+'）'))
              if(!choice)throw Error('Missing action choice '+source+'/'+n)
              choice.click()
            }
            const layer=kind==='弹出窗口'?'popup':kind==='同址条件显示'?'menu':'page'
            if(!board.querySelector('svg[data-layer="'+layer+'"][data-window="'+target+'"]'))throw Error('Target mismatch '+source+'/'+n+' → '+target)
          }
        }""",tasks[first:first+20])
    return len(tasks),outside


def check_interactions(page):
    board = page.locator("#demoBoard")

    def at(w):
        expect(board.locator('svg[data-layer="page"]')).to_have_attribute("data-window",str(w))

    def go(w):
        page.locator("#projectOpen").click()
        page.locator("#projectFilter").select_option("named")
        page.locator("#projectSearch").fill("#"+str(w))
        page.locator("#projectRows button").filter(has_text=re.compile(rf"^#{w}\s")).click()

    def tap(w,n):
        board.locator(f'.demo-hit[data-owner="{w}"][data-control="{n}"]').click(timeout=5000)

    at(10)
    tap(10,10)
    at(40)
    tap(12,5)
    tap(26,4)
    at(20)
    tap(20,28)
    at(401)
    tap(400,5)
    tap(433,1)
    at(425)
    # Read the off-state and preview the actual next frame of the same control.
    visual = board.locator('[data-visual="425/11"] image')
    before = visual.get_attribute("href")
    page.locator("#sampleMode").check()
    tap(425,11)
    page.locator("#sampleState").select_option("1")
    page.locator("#sampleApply").click()
    assert visual.get_attribute("href") != before
    page.locator("#sampleMode").uncheck()
    go(113)
    page.locator("#sampleMode").check()
    tap(113,77)
    page.locator("#sampleValue").fill("30")
    page.locator("#sampleApply").click()
    expect(board.locator('[data-visual="113/77"] text')).to_have_text("30")
    expect(board.locator('[data-visual="113/76"] text')).to_have_text("—")
    page.locator("#sampleMode").uncheck()
    tap(113,21)
    at(1203)
    tap(1203,1)
    expect(board.locator('[data-visual="113/77"] text')).to_have_text("30")
    page.locator("#sampleReset").click()
    expect(board.locator('[data-visual="113/77"] text')).to_have_text("—")
    page.locator("#projectLinks").click()
    row = page.locator("#projectRows button").filter(has_text=re.compile(r"#4 WC #3\s*·"))
    row.click()
    expect(board.locator('svg[data-layer="menu"]')).to_have_attribute("data-window","33")
    page.keyboard.press("Escape")
    expect(board.locator('svg[data-layer="menu"]')).to_have_count(0)
    page.locator("#eventOpen").click()
    page.locator("#eventSearch").fill("EtherCAT总线网络故障")
    expect(page.locator("#projectRows .record").first).to_contain_text("EtherCAT总线网络故障")
    page.locator("#projectDismiss").click()
    page.set_viewport_size({"width":390,"height":844})
    go(20)
    tap(20,28)
    at(401)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.set_viewport_size({"width":1440,"height":960})


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("html",type=Path)
    p.add_argument("statistics",type=Path)
    p.add_argument("--chromium")
    p.add_argument("--csv",type=Path)
    args=p.parse_args()
    stats=json.loads(args.statistics.read_text(encoding="utf-8"))
    report, errors, external = [], [], []
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=args.chromium)
        page=browser.new_page(offline=True,viewport={"width":1440,"height":960})
        page.on("pageerror",lambda error:errors.append(str(error)))
        page.on("request",lambda r:external.append(r.url) if r.url.startswith(("http:","https:")) else None)
        page.goto(args.html.resolve().as_uri())
        check_interactions(page)
        frames,fonts=resources(page,stats["inspection"])
        targets,outside=check_targets(page,stats)
        for w in expected_windows(stats):
            wid,width,height,visuals,hits=page.evaluate(VISIT,w)
            assert (wid,width,height)==(w["id"],w["width"],w["height"]),w["id"]
            assert visuals==w["visuals"] and hits==w["hits"],(wid,len(visuals),len(w["visuals"]),len(hits),len(w["hits"]))
            result = ("无名称系统记录" if not w["name"] else "本页含已定位控件" if w["own"]
                      else "仅有底层布局" if visuals else "仅有窗口记录")
            report.append([wid,w["name"],width,height,",".join(map(str,w["bases"])),w["own"],len(visuals),len(hits),result,"通过"])
        browser.close()
    assert not errors and not external,(errors,external)
    if args.csv:
        args.csv.parent.mkdir(parents=True,exist_ok=True)
        with args.csv.open("w",encoding="utf-8-sig",newline="") as f:
            writer=csv.writer(f)
            writer.writerow(["窗口编号","工程窗口名称","宽(px)","高(px)","实际绘制的底层编号","本页有坐标的控件","绘图控件含底层及画布外","画布内可操作区域含底层","窗口内容","浏览器结构核验"])
            writer.writerows(sorted(report,key=lambda row:row[0]))
    print(f"{len(report)} windows; {targets} on-canvas target handlers exercised, {outside} definitions outside canvas; "
          f"{frames} image states decoded, {fonts} fonts loaded, no external requests.")


if __name__=="__main__":
    main()
