# 星空档案馆 — 工作区说明书

## 环境

- Windows 11（zh-CN），只有 **PowerShell 5.1**（没有 `pwsh`）；执行策略 Restricted，跑 `.ps1` 要用 `powershell.exe -ExecutionPolicy Bypass -File`。
- `workspace-write` 沙箱**拦掉所有出网、也写不了工作区外**：联网（`git push` / `npm i` / `winget`）和全局配置需要 `danger-full-access`。
- PS 5.1 读写中文文件必须带 `-Encoding UTF8`，否则按 GBK 解码出乱码。

## 构建与测试

- 已装：Git 2.56、Node 26.13（npm 11.20）、Rust 1.100 + MSVC（VS Build Tools 2022）。
- DSH 进程的 PATH 是旧的，命令开头先刷新：
  ```powershell
  $m=[Environment]::GetEnvironmentVariable('Path','Machine'); $u=[Environment]::GetEnvironmentVariable('Path','User'); $env:Path="$m;$env:USERPROFILE\.cargo\bin;$u"
  ```
- `npm run app:dev` / `npm run app:build`（可加 `-- --no-bundle`）、`node scripts/tauri.mjs build --bundles nsis` 出安装包。
  **必须走这些包装脚本**：它们把编译产物放到 `%LOCALAPPDATA%\StarryArchive\target`，原因见「坑」第一条。
- 校验手段：`tsc --noEmit`、`npm run build`、`node <测试文件>`。**UI 只能在用户桌面上肉眼验证**。

## 架构

- Tauri 2 + Vite 8 + 原生 TypeScript，无框架，单窗口；`productName` 保持 ASCII（`StarryArchive`），窗口标题用中文。
- `src/domain/`：`types.ts` 文档模型（板块 + 条目版本链）、`time.ts` 时间数学、`project.ts` 更新制投影、`mutations.ts` 纯函数改写、`serialize.ts` 存档校验。
- **两种时间轴**（`TimeAxis.kind`）：
  - `calendar`：单位是 年-月-日 或 年-月-日-时-分-秒 → 真实公历（Hinnant 算法），闰年与月长正确，非法日期夹到当月最后一天。
  - `radix`：其余格式（年-季、页…）→ **稠密编码**（数字取 `值-1`，有上界维度进制取 `max`），相邻时间点坐标恒差 1。
  - 每个轴有 `minIndex`，游标拖不过起点；起点左侧画斜纹「档案之外」死区。
- 刻度：`periodStart` / `nextPeriod` 逐周期生成（**不要**用步长乘法），`collectTickMarks` 收集并跳过粗刻度已占位置；三层阈值 88 / 46 / 14px。
- 投影：条目取 `stamp ≤ 当前时间点` 的最新版本，排序按首次出现时间；同一时间点重复写入是覆盖。
- 存储：库内 `%APPDATA%\com.starsky227.archive\archives\<id>.json`，或外部 `.stararchive`（`state.externalPath` 决定写回哪）。Rust 命令：`storage_dir` / `startup_path` / `list_archives` / `read_archive` / `write_archive` / `delete_archive` / `read_text_file` / `write_text_file` / `open_folder`。
- 插件：`tauri-plugin-dialog`（capability 加 `dialog:default`）、`tauri-plugin-single-instance`（**必须第一个注册**）。双击关联靠 `bundle.fileAssociations`，只有安装版生效。
- 界面：菜单栏在顶部（文件/编辑/视图/帮助）；时间轴在底部、播放头固定居中；松手与滚轮停下后吸附到最小单位。
- 取舍：板块的名称与标签不参与时间旅行，只有条目有版本链（有意为之）。

## 坑

- **WebView2 起不来**：exe 放在工作区目录内启动会报 `HRESULT 0x800700AA`（事件日志 `0xc0000409`）。工作区带 DSH 的低完整性标签和能力 ACE，换个目录就正常，所以编译产物必须放工作区外。`icacls /setintegritylevel` 在受限令牌下改不动标签。
- **不要用 `Start-Process` 起 GUI 做验证**：命令会挂住。要抓 panic 就用 `-RedirectStandardError <文件>`（文件重定向，不是管道）。
- release 的 `strip + panic=abort` 让崩溃只剩 `0xc0000409`，没有堆栈；要看堆栈编 `--debug`。
- 程序运行中覆盖不了目标 exe（`拒绝访问`），打包前先确认没在运行。
- `node --test` 在沙箱里 `spawn EPERM`，直接 `node src/domain/time.test.ts` 跑；tsc 检查测试需 `@types/node` 与 tsconfig 的 `"types": ["node"]`。
- 工作区根目录曾被 ACL 挡住（缺 `WRITE_OWNER`），用 skill `diagnose-windows-sandbox-acl` 修好；回滚脚本在 `E:\K_K\dsh-acl-recovery`。

## 项目

- 需求见 `星空档案馆软件规划.txt`；当前是 **v0.2 时间轴架构**。
- 远程：`https://github.com/Starsky227/starry-archive`（私有，`main` 跟踪 `origin/main`）；账号 `Starsky227`，凭据走 Git Credential Manager（已存 Windows 凭据管理器，免密 push）。
- 下一步候选：正文 `[[实体]]` 引用与悬停浮窗、报纸式分区布局、拖拽导入、撤销/重做。
