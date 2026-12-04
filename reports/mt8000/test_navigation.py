"""Exercise the MT8000 offline report at the hit positions a user can actually click."""
import argparse
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def exercise(page, url):
    board = page.locator("#demoBoard")

    def screen(page_id, popup=None, menu=None):
        expect(board.locator("svg[data-layer=page]")).to_have_attribute("data-window", str(page_id))
        for layer, target in (("popup", popup), ("menu", menu)):
            frame = board.locator(f"svg[data-layer={layer}]")
            if target is None:
                expect(frame).to_have_count(0)
            else:
                expect(frame.last).to_have_attribute("data-window", str(target))

    def tap(owner, ordinal):
        board.locator(f"rect.demo-hit[data-owner='{owner}'][data-control='{ordinal}']").click(timeout=4000)

    def start(window):
        page.locator("#demoStart").select_option(str(window))

    page.goto(url)
    if page.locator("body").get_attribute("data-demo-start") == "20":
        screen(20)
        page.locator("#demoExamples").get_by_role("button", name="步序诊断").click()
        screen(113)
    else:
        expect(page.locator("#inspectPanel")).to_be_visible()
        page.locator("#demoTab").click()
        expect(board).to_be_visible()
    # A link fragment must also work when the report is already open.
    page.goto(url + "#demo/20")
    screen(20)
    assert board.locator("svg[data-layer=page]").evaluate("""e => {
        const rect = e.getBoundingClientRect(), origin = new DOMPoint(0,0).matrixTransform(e.getScreenCTM())
        return Math.abs(rect.left - origin.x) < 1 && Math.abs(rect.top - origin.y) < 1
    }"""), "Off-screen controls could bleed into the margins"
    tap(20, 28)
    screen(401)
    tap(400, 5)  # Inherited side panel.
    screen(433)
    tap(433, 1)
    screen(425)
    tap(425, 11)
    expect(page.locator("#demoStatus")).to_contain_text("Application.Station.EM01V.Axis_X1.In.Home_HMI")
    tap(425, 125)
    screen(1500)
    tap(1500, 1)  # Native return resolves to the actual source in the visit history.
    screen(425)
    tap(425, 126)
    screen(426)
    page.locator("#demoBack").click()
    screen(425)

    tap(12, 4)  # Shared bottom button, then the menu's own combination key.
    screen(425, menu=28)
    expect(board.locator("[data-layer=menu]")).to_have_attribute("y", "883")
    tap(28, 8)
    choices = page.locator("#demoDialog")
    expect(choices).to_be_visible()
    expect(choices.get_by_text("#120 运行状态1", exact=False)).to_be_visible()
    page.keyboard.press("Escape")
    expect(choices).to_be_hidden()
    screen(425, menu=28)
    tap(28, 8)
    choices.get_by_text("#118 运行状态", exact=False).click()
    screen(118)
    tap(118, 215)
    screen(118, popup=1201)
    expect(board.locator(".demo-hit[data-owner='118']")).to_have_count(0)
    page.keyboard.press("Escape")
    screen(118)
    tap(118, 216)
    screen(118, popup=124)
    page.locator("#demoClose").click()
    screen(118)

    start(113)
    expect(page.locator("#demoBack")).to_be_disabled()
    tap(113, 21)
    screen(1203)
    tap(1203, 1)
    screen(113)
    tap(113, 21)
    tap(1203, 91)
    screen(139)

    start(76)
    tap(76, 27)
    screen(76, popup=77)
    tap(77, 34)  # Native close.
    screen(76)
    start(140)
    expect(board.locator(".demo-hit[data-owner='140'][data-control='181']")).to_have_count(0)

    page.set_viewport_size({"width": 390, "height": 844})
    start(20)
    page.locator("#demoMarks").check()
    tap(20, 28)
    screen(401)
    page.locator("#demoZoom").check()
    assert board.evaluate("e => e.scrollWidth > e.clientWidth")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    tap(400, 5)
    screen(433)
    page.locator("#winTab").click()
    expect(page.locator("#content h2")).to_contain_text("#433")
    page.locator("#tagTab").click()
    expect(page.locator("#query")).to_be_visible()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("html", type=Path)
    parser.add_argument("--chromium", help="Use an existing Chromium executable")
    args = parser.parse_args()
    errors, external = [], []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=args.chromium)
        context = browser.new_context(offline=True, viewport={"width": 1440, "height": 960})
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("request", lambda r: external.append(r.url) if r.url.startswith(("http:", "https:")) else None)
        exercise(page, args.html.resolve().as_uri())
        browser.close()
    assert not errors, errors
    assert not external, external
    print("MT8000 offline navigation passed on desktop and mobile viewports.")
