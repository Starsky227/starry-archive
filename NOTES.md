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

- 形态：本地离线记事本小工具，单窗口。**技术栈定为 Tauri 2 + Vite 8 + 原生 TypeScript**（不用前端框架，为了依赖少）。
- 前端：`index.html` / `src/main.ts`（界面与自动保存）/ `src/notes.ts`（数据层）/ `src/styles.css`（深空主题）。
- 存档：Rust 端 `load_notes` / `save_notes` / `storage_path` 三个命令，JSON 存 `%APPDATA%\com.starsky227.archive\notes.json`，写入用「先写 `.tmp` 再 rename」保证原子性。
- 浏览器降级：`src/notes.ts` 用 `"__TAURI_INTERNALS__" in window` 判断环境，非 Tauri 时退到 localStorage —— 这样没装 Rust 也能 `npm run dev` 调 UI。
- 关键版本（2026-11）：vite 8.3.8、typescript 6.0、@tauri-apps/api 2.x、tauri 2、Rust edition 2024。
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
- 本机**没装 gh CLI**，建仓库走这条路（可行，已验证 201）：
  1. 触发 GCM 拿令牌（40 位）：`"protocol=https`nhost=github.com`n`n" | git credential fill`，输出里的 `password=` 就是 token；不存在的仓库 `git ls-remote` 只返回 404，**不会**弹登录。
  2. 用它调 API 建库：`curl.exe -X POST https://api.github.com/user/repos -H "Authorization: token $tok" -H "Content-Type: application/json" --data-binary @body.json`（`private:true`、`auto_init:false`）。
  3. `git remote add origin <https 地址>` 后 `git push -u origin main` 即免登录。
  令牌不要落盘到项目目录，用完立刻删临时文件。

## 项目

- 目标：本地离线记事本类小工具（MVP 离线，未来可能联网版）。
- 已初始化 git 仓库（分支 `main`），首个提交 `2c0855e`。远程仓库尚未创建。
- GitHub 账号：`Starsky227` / `kennywang237@gmail.com`；认证走 Git Credential Manager，不需要 SSH 密钥。凭据已存入 Windows 凭据管理器，之后 push/pull 免登录。
- 远程：`https://github.com/Starsky227/starry-archive`（**私有**），`main` 已跟踪 `origin/main`。改公开：`gh repo edit --visibility public` 或网页 Settings。
- 待办：Tauri 编译需要 Rust 工具链 + 微软 C++ 生成工具，**尚未安装**；装好后才能 `npm run tauri dev` / `tauri build`。
