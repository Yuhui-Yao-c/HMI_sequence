# HMI_sequence

本仓库维护 MT8000 的 HMI 工程文件和用于读取工程的 DSH 工作流。后续对解码器、工作流说明和测试的修改都提交到本仓库。

| 路径 | 内容 |
| --- | --- |
| [source/](source/) | 从设备工程包还原的全部文件，保留 `config`、`script`、`mt8000/` 和 `runtime/` 的相对位置。`source/mt8000/project` 是本工程的威纶通 EasyBuilder Pro 编译运行文件。 |
| [workflows/dsh-automation-inspector/](workflows/dsh-automation-inspector/) | DSH 插件源码、工作流说明、各工程格式的解码器和上游测试脚本。HMI 工具入口在 `hmi.js`，威纶通解码器在 `assets/ebpro-decode.mjs`。 |

工作流引自 `agentthink/dsh-automation-inspector`，插件包名为 `dsh-plc-decode`。作者、导入版本和 MIT 许可证见[第三方引用声明](THIRD_PARTY_NOTICES.md)。

## 用 DSH Web 读取当前工程

在仓库根目录打开 PowerShell。插件通过 `.exob` 扩展名识别威纶通编译文件，因此先将工程复制到 `local-run/`，再从本仓库的工作流源码打包安装。

```powershell
New-Item -ItemType Directory -Force ./local-run | Out-Null
Copy-Item -LiteralPath ./source/mt8000/project -Destination ./local-run/project.exob -Force
$package = npm pack ./workflows/dsh-automation-inspector --pack-destination ./local-run --silent
dsh plugin --profile web add (Resolve-Path "./local-run/$package").Path
```

从仓库根目录启动或重启 `dsh web`，将该目录选为会话工作区。当前插件通过 PowerShell 执行解码，在 Linux 上也需要选择 PowerShell 执行器。可以在会话中发送下面这条消息。

```text
/hmi-decode-workflow 请调用 hmi-decode 解码 local-run/project.exob，输出到 local-run/result，然后读取生成的 HMI解码报告.md 并核对统计。
```

报告和结构化统计分别写入 `local-run/result/HMI解码报告.md` 和 `local-run/result/08-统计.json`。`local-run/` 用于本机测试，Git 会忽略其中的工程副本、插件包和解码结果。

本工程的窗口、事件、文字库和 PLC 标签核验结果，以及需要工程方核对的报警编号，见 [MT8000 工程解析与问题定位](reports/mt8000/README.md)。
