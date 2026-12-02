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
/hmi-decode-workflow 请调用 hmi-decode 解析 source/mt8000/project，输出到 local-run/result，再读取 HMI解码报告.md，核对窗口、事件、文字库和 PLC 标签数。
```

威纶通解码器支持 Bash 和 PowerShell。工程目录 `source/`、`source/mt8000/` 和无扩展名的运行文件均可直接读取。输出中的 `10-画面.tsv` 按窗口编号列出画面。`11-文字对象.tsv` 给出各状态文本的窗口和控件类型，按句柄索引、窗口编号可在 `15-窗口控件.tsv` 回查引用位置。`12-报警事件.tsv` 列出经引用核实的事件，`16-控件标签引用.tsv` 可按窗口编号查 PLC 基标签。完整数据与文件偏移在 `08-统计.json`。本机的运行结果存放于 `local-run/`。

实测结果、复现命令和 11 条工程报警文字复核项见 [MT8000 工程解析与核验](reports/mt8000/README.md)。
