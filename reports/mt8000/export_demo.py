"""Open the MT8000 offline report in demonstration mode with three example starting pages."""
import argparse
from pathlib import Path


def export_demo(report, output):
    html = report.read_text(encoding="utf-8")
    presets = 'data-demo-start="" data-demo-examples=""'
    if html.count(presets) != 1:
        raise ValueError("需要支持操作演示的原始 窗口与变量.html")
    if report.resolve() == output.resolve():
        raise ValueError("请给示例单独指定文件名")
    help_text = """<details><summary>这三个页面可以怎样操作？</summary>
  <ul>
    <li>在「工位手动操作界面」点「EM01_顶盖上料模组」，再点右侧「轴控制」和「1# EM01-SV01顶盖吸塑盘移载X轴」。在轴页面点「回原」可查看绑定变量。</li>
    <li>在「步序诊断」点右侧下箭头翻到第二页。点上箭头可翻回，再连续点下箭头可到 Ethercat 诊断。</li>
    <li>在「运行状态」点「自动流程步」或「NG线体」打开弹窗。用「关闭弹窗」或 Esc 回到运行状态。</li>
  </ul></details>"""
    examples = '<div class="demo-examples" id="demoExamples" hidden>'
    if html.count(examples) != 1:
        raise ValueError("未找到示例入口")
    html = html.replace(presets, 'data-demo-start="20" data-demo-examples="20,113,118"')
    html = html.replace('<title>HMI 窗口与变量</title>', '<title>MT8000 页面操作演示</title>')
    html = html.replace(examples, help_text + "\n  " + examples)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(html, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    export_demo(args.report, args.output)
