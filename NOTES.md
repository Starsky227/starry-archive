# 星空档案馆 — 工作区说明书

## 环境

- 系统：Windows 11 Build 26200，区域/语言 zh-CN，控制台代码页为 GBK（中文）。
- Shell：宿主只有 Windows PowerShell **5.1**（`pwsh` 即 PowerShell 7 未安装，命令里写 `pwsh` 会报 CommandNotFound）；工具默认走 `pwsh -Command` 但实际落在 5.1 上。
- 执行策略：所有作用域均为 `Undefined`（等价 Restricted），**直接运行 `.ps1` 会被拒绝**（`UnauthorizedAccess`）。绕过方式：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File '<脚本>'`。
- 沙箱行为（2026-11 实测）：
  - `workspace-write` 模式下**所有出网请求被拦掉**：`curl` 返回 `HTTP=000`，`Invoke-WebRequest` 报「基础连接已经关闭」，但 TCP 443 可连（`Test-NetConnection` 为 True）。要联网（git clone/push、npm install、winget）必须临时提权到 `danger-full-access`。
  - `workspace-write` 下**工作区外不可写**：`git config --global` 写 `C:\Users\Bokai\.gitconfig` 报 `could not lock config file ... Permission denied`；全局配置需一次完全权限，或改用仓库级 `.git/config`。
- 磁盘：C: 约 280 GB 可用；E: 约 550 GB 可用。
- 中文输出在子进程 stderr 里可能乱码（GBK/UTF-8 不一致）；需要可靠中文时用 `[Console]::OutputEncoding` 或读文件，不要依赖子进程 stderr。

## 工具链

- 2026-11-13 之前本机**没有** git / node / npm / python / gh / VS Code（`python` 只是 Microsoft Store 占位符，`--version` 输出为空）。
- 已装（winget 1.29，静默安装，需一次完全权限）：
  - Git 2.56.0.4 → `C:\Program Files\Git\cmd\git.exe`（含 Git Credential Manager，系统级 `credential.helper=manager`）
  - Node.js LTS 26.13.1 → `C:\Program Files\nodejs\node.exe`，npm 11.20.0
- **PATH 陷阱**：装完后 DSH 进程仍持旧 PATH，新起的 pwsh 里 `git`/`node` 找不到。命令内临时刷新即可：
  ```powershell
  $m=[Environment]::GetEnvironmentVariable('Path','Machine'); $u=[Environment]::GetEnvironmentVariable('Path','User'); $env:Path="$m;$u"
  ```
  彻底解决需重启 DSH。
- `npm --version` 在 `$( ... 2>&1)` 形式下可能返回空串，改用 `& npm.cmd --version` 判断。
- git 全局配置已写入：`user.name=Starsky227`、`user.email=kennywang237@gmail.com`、`init.defaultBranch=main`、`core.autocrlf=true`、`core.quotepath=false`、`credential.helper=manager`。

## 架构

- 形态：以**时间轴**为核心的本地档案工具（不是记事本），单窗口。技术栈：Tauri 2 + Vite 8 + 原生 TypeScript，无前端框架。
- 领域模型（`src/domain/`）：
  - `types.ts`：`ArchiveDoc = { version: 2, meta, sections[], entries[] }`；`Section.kind` 为 `normal` / `entity`；`Entry.revisions[]` 是永不删改的版本链。
  - `time.ts`：时间点 = 与单位等长的整数向量；逐维字典序即先后；用「虚拟进制」`bases` 压成线性坐标（有上界用 `max+1`，无上界用「已出现的最大值+1」）。`stepStamp` 必须手写进位，**不能**用线性坐标加减（会丢进位链，已踩过）。
  - `project.ts`：`projectSections(doc, at)` 就是「更新制」—— 每个条目取 `stamp ≤ at` 的最新版本，`at=null` 取全链最新；条目排序按「首次出现的 stamp」而不是当前版本 stamp，否则改过的条目会跳到末尾。
  - `mutations.ts`：全部纯函数返回新 doc；同一时间点重复写入是覆盖（同 stamp 的 revision 替换）。
  - `serialize.ts`：读回时逐字段校验，结构不对返回 `null`，字段缺失补默认值。
- 存储：每份档案一个 JSON，`%APPDATA%\com.starsky227.archive\archives\<id>.json`。Rust 命令：`storage_dir` / `startup_path` / `list_archives` / `read_archive` / `write_archive` / `delete_archive` / `read_text_file` / `write_text_file` / `open_folder`；id 只允许 `[A-Za-z0-9-_]` 防路径穿越；写入仍走临时文件 + rename。
- 存档两种形态：**库内存档**（app data，新建档案走这条）与**外部文件**（`.stararchive`，通过「打开存档…」或双击关联打开，改动直接写回原路径）。`state.externalPath` 决定 `flush()` 写哪儿。
- Tauri 插件：`tauri-plugin-dialog`（文件对话框，capability 需加 `dialog:default`）、`tauri-plugin-single-instance`（**必须第一个注册**，把第二次启动的 argv 转成 `open-file` 事件发给已有窗口）。双击关联还需 `bundle.fileAssociations`，且只有**安装版**才会注册注册表项。
- 时间轴两种模式（`TimeAxis.kind`）：
  - `calendar`：单位正好是 年-月-日 或 年-月-日-时-分-秒 时启用。线性坐标 = 公历日序（带时分秒时按秒），`daysFromCivil` / `civilFromDays` 用 Hinnant 算法，闰年与月长按真实公历；`2月30日` 会被夹到当月最后一天。
  - `radix`：其余格式（年-季、页、时-分-秒……）用混合进制，最高维不取模。
  - 每个轴有 `minIndex`（第 1 年 1 月 1 日 / 全 1 起点），游标不允许拖到它左边；时间轴在起点左侧画斜纹「档案之外」死区。
- 刻度生成**不能**用「步长 × n」：混合进制必须用**稠密编码**（数字取 `值-1`，有上界维度进制用 `max`），否则 `1..max` 会留下 0 号位，同一周期多一格、左侧刻度还会因为 `stampFromIndex` 夹取而整块消失。现在按 `periodStart` / `nextPeriod` 逐周期生成，粗刻度先占位、细刻度用 `Set<index>` 跳过重复位置。回归测试在 `src/ui/timeline.test.ts` 的 `collectTickMarks` 用例里。
- 交互：拖拽结束 / 滚轮停下 180ms 后，游标吸附到最近的最小单位（`Timeline.snapToUnit`，即 `Math.round(centerIndex)`，稠密编码下等价于最近季/日/秒）。
- 界面契约（2026-11-14 改版）：菜单栏在最顶部（文件/编辑/视图/帮助）；时间轴固定在窗口**底部**；**播放头固定居中**，滚动/拖动的是刻度条（`Timeline` 内部维护 `centerIndex`，不用原生 scroll，避免浏览器 33M px 宽度上限）；刻度按 `MAJOR_SPACING=88` / `FINE_SPACING=46` / `MINOR_SPACING=14` 三层换档。
- 浏览器降级：`src/storage.ts` 用 `"__TAURI_INTERNALS__" in window` 判断环境，非 Tauri 时退到 localStorage —— 没装 Rust 也能 `npm run dev` 调 UI。
- 有意为之的取舍：**板块本身不参与时间旅行**（名称/标签改动立刻生效），只有条目有版本链。规划里没要求板块改名也留历史，先按简单实现。
- 关键版本（2026-11）：vite 8.3.8、typescript 6.0、@tauri-apps/api 2.x、tauri 2.12、Rust edition 2024。
- `productName` 保持 ASCII（`StarryArchive`，决定 exe 名），窗口标题用中文「星空档案馆」。
- Rust 侧工具链（2026-11-13 装好）：rustup 1.29.3、rustc/cargo 1.100.0、默认 `stable-x86_64-pc-windows-msvc`；MSVC 14.44.35207 来自 VS Build Tools 2022 的 `VCTools` 工作负载（`C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`）。
- 构建命令与耗时：`npm run tauri build -- --no-bundle` 首次 release 编译约 **4m44s**，产物 `src-tauri/target/release/starry-archive.exe`（约 4.1 MB）。去掉 `--no-bundle` 会再生成 NSIS/MSI 安装包到 `src-tauri/target/release/bundle`。
- `src-tauri/Cargo.lock` 已纳入版本控制（应用类项目应锁定依赖版本）。

## 坑

- 工作区根目录曾被 Windows 文件权限挡住（DSH 无法取得 `WRITE_OWNER`，报 `SetNamedSecurityInfoW failed (Win32 5)`）。已用 skill `diagnose-windows-sandbox-acl` 修复；备份与回滚脚本在 `E:\K_K\dsh-acl-recovery`。
- 该修复脚本无法直接 `&` 执行（执行策略 + `$script:` 变量在 scriptblock 里未初始化），必须用 `powershell.exe -ExecutionPolicy Bypass -File` 跑。
- 用 `npm create tauri-app@latest . -m npm -t vanilla-ts -y` 会失败：npm 把 `-m`/`-t` 当自己的参数吞掉，剩下参数不够 → `IO error: not a terminal`。正确写法：
  ```powershell
  cmd.exe /c "npx --yes create-tauri-app@latest <目录> -m npm -t vanilla-ts --identifier com.starsky227.archive --yes"
  ```
  它会生成到指定子目录（不能直接生成到非空目录），再移到根目录。
- git 全局 `core.autocrlf=true`，add 时会打印一堆 `LF will be replaced by CRLF` 警告，属正常现象，不影响提交。
- 脚手架默认带 `tauri-plugin-opener` 依赖 + `opener:default` 能力项；删依赖时必须同时删 `lib.rs` 的 `.plugin(...)`、`capabilities/default.json` 里的 `opener:default`，否则权限校验报未知项。
- **不要试图在本会话里 `Start-Process` 启动 GUI 程序验证**：命令会一直挂着（子进程持有 stdout 管道，即使 `danger-full-access` 也一样），杀掉命令又会连带结束子进程。GUI 验证只能让用户自己双击 exe。
- 沙箱连 loopback 也拦：`Invoke-WebRequest http://127.0.0.1:1420` 在 `workspace-write` 下报「无法连接到远程服务器」，但 Vite 本身是起得来的 —— 不能拿它判断服务是否正常，让用户开浏览器看。
- **PowerShell 5.1 读 UTF-8 中文文件必须显式 `-Encoding UTF8`**：`Get-Content package.json -Raw` 不加参数会按 GBK 解码，显示成乱码甚至看起来像 JSON 坏掉（曾误判 package.json 损坏）。写文件同理。
- `node --test` 在沙箱里会 `spawn EPERM`（每个测试文件一个子进程）。绕过：直接 `node src/domain/time.test.ts`，`node:test` 在进程内照样跑。`npm test` 脚本留给用户在正常终端用。
- tsc 检查 `node:test` 测试文件需要 `@types/node` + tsconfig 里 `"types": ["node"]`，否则报 `TS2591 Cannot find name 'node:test'`。
- **WebView2 在 DSH 工作区目录里初始化会失败（重大坑，2026-11-14 查清）**：
  - 现象：exe 放在 `E:\K_K\DSH程序工作区-星空档案馆\...` 下启动，窗口一闪或不出现，进程直接退出；Windows 事件日志是 `Application Error 1000`，异常码 `0xc0000409`（= Rust `panic = "abort"`）。
  - 真正原因：`Failed to setup app: runtime error: failed to create webview: WebView2 error: WindowsError(HRESULT(0x800700AA) 请求的资源在使用中)`。
  - 定位过程：把同一个 exe 复制到 `E:\星空测试`、`E:\K_K\sa-ascii`、`%LOCALAPPDATA%\Temp\sa-probe` 全部能正常启动；把 CWD 指到工作区、exe 在工作区外也正常 → **只跟 exe 所在目录是不是工作区有关**。
  - 工作区根目录多出来的东西：`Everyone:(CI)(DENY)(DC)`、`S-1-4-684451322-713561499:(OI)(CI)(W,D,DC)`（能力 SID）、`Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`。父目录 `E:\K_K` 没有低完整性标签，是工作区这一层被 DSH 加的。
  - **规避（已验证）**：编译产物放工作区外。`npm run app:build` / `npm run app:dev` 走 `scripts/tauri.mjs`，把 `CARGO_TARGET_DIR` 设成 `%LOCALAPPDATA%\StarryArchive\target`，exe 落在那里就能跑。
  - 注意：`icacls /setintegritylevel` 在 DSH 的受限令牌下会 `Failed processing 1 files`，改不动标签；要改得让用户在自己的终端里做。
- **GUI 程序 panic 怎么抓**：用 `Start-Process -RedirectStandardError <文件> -RedirectStandardOutput <文件> -PassThru` 启动（文件重定向，不是管道），等几秒再读文件，就能拿到 stderr 里的 panic 文本；直接 `& exe` 或把子进程输出接管道会让整条命令挂死。
- release 配置 `strip = true` + `panic = "abort"` 时崩溃只有 `0xc0000409`、没有可读堆栈；要看堆栈用 `npm run app:build -- --debug` 编 debug 版再跑。
- 本机**没装 gh CLI**，建仓库走这条路（可行，已验证 201）：
  1. 触发 GCM 拿令牌（40 位）：`"protocol=https`nhost=github.com`n`n" | git credential fill`，输出里的 `password=` 就是 token；不存在的仓库 `git ls-remote` 只返回 404，**不会**弹登录。
  2. 用它调 API 建库：`curl.exe -X POST https://api.github.com/user/repos -H "Authorization: token $tok" -H "Content-Type: application/json" --data-binary @body.json`（`private:true`、`auto_init:false`）。
  3. `git remote add origin <https 地址>` 后 `git push -u origin main` 即免登录。
  令牌不要落盘到项目目录，用完立刻删临时文件。

## 项目

- 目标：以时间轴为核心的本地档案工具，需求见根目录 `星空档案馆软件规划.txt`。MVP 离线，未来可能联网。
- 里程碑：v0.1 记事本（已废弃）→ **v0.2 时间轴架构**（多档案 / 自定义时间格式 / 更新制投影 / 板块与条目版本链 / 标签置顶筛选 / 时间轴缩放平移）。旧的 `src/notes.ts` 与 `load_notes` 系列命令已删除。
- GitHub 账号：`Starsky227` / `kennywang237@gmail.com`；认证走 Git Credential Manager，不需要 SSH 密钥。凭据已存入 Windows 凭据管理器，之后 push/pull 免登录。
- 远程：`https://github.com/Starsky227/starry-archive`（**私有**），`main` 已跟踪 `origin/main`。改公开：`gh repo edit --visibility public` 或网页 Settings。
- 验证手段：`tsc --noEmit`、`node <测试文件>`、`npm run build`、`cargo check --offline`、`npm run tauri build -- --no-bundle`。**UI 只能在用户机器上肉眼验证**（沙箱起不了浏览器、也启动不了 GUI 程序）。
- 下一步候选：正文 `[[实体]]` 引用 + 悬停浮窗、报纸式分区布局、导出 Markdown、撤销/重做。板块改名目前不留历史（有意取舍）。
