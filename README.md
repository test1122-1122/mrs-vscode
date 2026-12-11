# 在 VS Code 中开发 MounRiver 工程

这四个本地扩展将 MounRiver Studio 3 的工程、GCC 构建、WCH-Link 烧录调试和固件分析接入 Windows 桌面版 VS Code。烧录与调试的布局参考 EmberProbe。工具链、SDK 和探针驱动来自本机的 MounRiver 安装。

## 安装和第一次构建

1. 在此仓库的 PowerShell 中运行 `& .\scripts\install.ps1` 安装 `dist` 中的四个 VSIX，随后在 VS Code 中执行 **Developer: Reload Window**。使用图形界面安装时，从 **Extensions → Install from VSIX…** 先安装 MRS Project，再安装其余三个包。
2. 默认安装路径为 `C:\MounRiver\MounRiver_Studio3`。其他位置请在 VS Code 用户设置里将 `mrs.installPath` 指向含 MRS 可执行程序和 `resources` 的安装根目录。调试还需要安装 **Cortex-Debug**（`marus25.cortex-debug`）。
3. 在 VS Code 中打开工程目录。活动栏 **MRS Workbench → Projects** 可切换活动工程和构建配置，也可打开已有的 `.wvproj` / `.wvsln`。从零开始时选 **MRS Project: New SDK Project…**，搜索芯片型号，选择新目录。
4. 按 **Ctrl+Shift+B**，选择 **MRS: Build**。固件位于工程的 `.mrs-build/<配置名>/`。编译错误显示在 **Problems** 面板，可以直接跳到源码。
5. 在 **Run and Debug → MRS Flash & Debug** 核对固件、芯片和探针模式。**Flash and Verify** 写入并校验固件。按 **F5** 选 **MRS: Launch** 可调试程序，**MRS: Attach** 可附加到已有固件。侧栏支持手动选 ELF，也可以恢复使用活动工程的构建产物。

## 四个扩展

| 扩展 | 可用功能 |
| --- | --- |
| MRS Project | 打开 MRS 工程、解决方案和 Eclipse CDT 工程，按 SDK 模板创建工程，切换活动工程和构建配置。可编辑当前原生配置的 C/C++ 头文件路径与宏定义，也可导入指定范围的 Keil C 工程。 |
| MRS Build | 调用匹配的 ARM 或 RISC-V GNU 工具链，支持构建、清理、重建、解决方案构建和 CMake 导出。固件项目生成 ELF、HEX、MAP，静态库项目生成 .a。 |
| MRS Flash & Debug | 基于 WCH OpenOCD、GNU GDB 和 Cortex-Debug 提供烧录、校验、启动和附加。支持 SDK SVD 与自定义 SVD，支持连接外部 GDB Server。 |
| MRS Tools | 查看 ELF 段大小与最大符号、源码行对应的反汇编、GCC 栈帧记录，以及 TFLite 模型的 INT8、张量和算子信息。可打开已安装的 WCH-LinkUtility、ISP Studio、GUI Designer、TouchKey 等工具，或在活动工程目录中打开 WCH Agent 交互终端。 |

## 工程与工具链兼容范围

- **构建。** 当前实现读取 MRS 或 CDT 的受支持配置，直接调用对应的 GCC、链接器驱动和 binutils。每次重新编译全部源文件。自定义构建前后脚本需要手动迁移。构建和 CMake 导出都会生成 `compile_commands.json`，可供 clangd 或 C/C++ 扩展读取。`MRS: Export CMake Project` 将 CMake 工程写到 `.mrs-build/<配置名>/cmake/`，使用当前电脑上的工具链和工程路径。
- **解决方案。** 构建活动工程所属的 `.wvsln` 时遵循其 `BuildOrder`，遇到失败立即停止。活动工程未归属解决方案时，按发现顺序构建工作区中的工程。
- **Keil。** 导入针对 CH32F103、与 GNU 编译器兼容的 C 源码和工程内头文件。导入会创建新目录并采用 WCH SDK 的启动文件和链接脚本。自定义 scatter、ARMCC 专用语法、外部文件、预构建库和构建钩子需要手动迁移。
- **调试。** 默认路径覆盖 WCH-Link 的 RISC-V 模式和 CH32F103 的 ARM/SWD 模式。其他 ARM 目标与双核调试需要目标匹配的 OpenOCD 配置，双核调试还需指定内核端口。远程连接与 SVD 配置示例见 [调试插件说明](extensions/probe/README.md)。
- **分析。** 栈帧视图读取 GCC 使用 `-fstack-usage` 生成的 `.su` 文件，显示单个函数的记录。EdgeAI 分析调用 MRS 自带的模型检查器。WCH Agent 使用本机厂商配置，交互和模型服务由该工具提供。

## 重建和验证

在仓库根目录运行：

```powershell
& .\scripts\package.ps1
& .\scripts\smoke.ps1
```

打包脚本通过 npm 运行指定版本的 `@vscode/vsce`。验证脚本将安装包放入独立的 VS Code 测试配置，在临时目录展开 CH32V003 SDK 模板，检查工程的冷启动识别、构建任务、固件输出、CMake 导出、段大小、反汇编和错误定位。安装目录存在示例模型时也验证 EdgeAI 分析。该脚本使用本机 VS Code 和 MRS，测试期间会短暂打开 VS Code 窗口。
