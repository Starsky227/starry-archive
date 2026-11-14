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

## 坑

- 工作区根目录曾被 Windows 文件权限挡住（DSH 无法取得 `WRITE_OWNER`，报 `SetNamedSecurityInfoW failed (Win32 5)`）。已用 skill `diagnose-windows-sandbox-acl` 修复；备份与回滚脚本在 `E:\K_K\dsh-acl-recovery`。
- 该修复脚本无法直接 `&` 执行（执行策略 + `$script:` 变量在 scriptblock 里未初始化），必须用 `powershell.exe -ExecutionPolicy Bypass -File` 跑。

## 项目

- 目标：本地离线记事本类小工具（MVP 离线，未来可能联网版）。技术栈待定。
