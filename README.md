# HMI_sequence

本仓库维护 MT8000 的 HMI 工程文件和用于读取工程的 DSH 工作流。后续对解码器、工作流说明和测试的修改都提交到本仓库。

| 路径 | 内容 |
| --- | --- |
| [source/](source/) | 从设备工程包还原的全部文件，保留 `config`、`script`、`mt8000/` 和 `runtime/` 的相对位置。`source/mt8000/project` 是本工程的威纶通 EasyBuilder Pro 编译运行文件。 |
| [workflows/dsh-automation-inspector/](workflows/dsh-automation-inspector/) | DSH 插件源码、工作流说明、各工程格式的解码器和上游测试脚本。HMI 工具入口在 `hmi.js`，威纶通解码器在 `assets/ebpro-decode.mjs`。 |

工作流引自 `agentthink/dsh-automation-inspector`，插件包名为 `dsh-plc-decode`。作者、导入版本和 MIT 许可证见[第三方引用声明](THIRD_PARTY_NOTICES.md)。

## 用 DSH Web 读取当前工程

在仓库根目录从本仓库打包安装插件。下面以 PowerShell 为例。

```powershell
New-Item -ItemType Directory -Force ./local-run | Out-Null
$package = npm pack ./workflows/dsh-automation-inspector --pack-destination ./local-run --silent
dsh plugin --profile web add (Resolve-Path "./local-run/$package").Path
```

启动或重启 `dsh web`，选择仓库根目录作为会话工作区，可直接运行命令。

```text
/hmi-decode source/mt8000/project local-run/result
```

也可以让 DSH 加载工作流并读回报告。

```text
/hmi-decode-workflow 请调用 hmi-decode 解析 source/mt8000/project，输出到 local-run/result，再读取 HMI解码报告.md，读取窗口布局和变量中文索引，列出来源窗口与控件。
```

解码完成后，双击输出目录中的 **窗口与变量.html**。在「窗口」里按编号或名称选页，点击画布上的按钮或在下拉框选择控件，可读到各状态文字、绑定变量和已解析的跳转。「变量与点位」支持完整标签、名称末段、中文和 I/O 点号。点击某条绑定可直接定位到原窗口并框选控件。

**HMI全工程.html** 直接打开操作画面。当前 MT8000 工程从名为「开机窗口」的 10 号页开始，点「主界面」到 40 号页。可使用画面原按钮继续操作，也可在「工程目录」按编号、工位或名称查找全部窗口。「窗口关系」列出底层、切页、弹窗和条件窗口。「预览控件值」可选择工程提供的图形或文字状态，也可填入示例步号。示例只作用于选中的控件。「报警定义」支持检索工程报警原文，实时报警和历史记录需要现场数据。

「操作演示」可在原按钮位置直接切页。选 `#20 工位手动操作界面`，依次点击「EM01_顶盖上料模组」「轴控制」和「1# EM01-SV01顶盖吸塑盘移载X轴」，即可到达轴操作页。选 `#118 运行状态`，点「自动流程步」可叠加弹窗，再用工具栏或 Esc 关闭。条件菜单在本地预览，设备按钮显示绑定，实时读数以 — 表示。链接片段 `#demo/20` 可指定起点。

| 文件 | 可核对的内容 |
| --- | --- |
| `18-窗口布局.tsv` | 原始画布尺寸、底层窗口、控件矩形和表格单元格关系。空坐标表示该布局待核对。 |
| `19-变量文字索引.tsv` | 首组标签索引、窗口、控件、绑定字段、各状态原文及偏移。区分同控件、附加字段、相邻指示灯文字、同点号文字和事件。 |
| `20-窗口跳转.tsv` | 切页、弹窗、条件显示及返回或关闭；固定目标可追溯到字段偏移。 |
| `21-点表.tsv` | X/Y 点号、点位说明、原始窗口与状态，以及对应的首组 PLC 标签。保留只有点表说明的点号。 |

威纶通解码器支持 Bash 和 PowerShell。工程目录 `source/`、`source/mt8000/` 和无扩展名的运行文件均可直接读取。输出中的 `10-画面.tsv` 按窗口编号列出画面。`11-文字对象.tsv` 给出各状态文本的窗口和控件类型，按句柄索引、窗口编号可在 `15-窗口控件.tsv` 回查引用位置。`12-报警事件.tsv` 列出经引用核实的事件，`16-控件标签引用.tsv` 可按窗口编号查 PLC 基标签。完整数据与文件偏移在 `08-统计.json`。本机的运行结果存放于 `local-run/`。

实测结果、复现命令和 11 条工程报警文字复核项见 [MT8000 工程解析与核验](reports/mt8000/README.md)。
