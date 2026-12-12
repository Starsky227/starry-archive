# 开发环境搭建（Windows）

从一台**全新 Windows 电脑**开始，照着做就能把星空档案馆跑起来：
能改代码、能看界面、能跑测试、能出 exe。

> 这份文档假设你只有这个仓库，没有别人的现成环境。
> 全部手动操作，不依赖任何特定工具或 AI 代理。

**最终目标**（四条命令都能跑通）：

```powershell
npm run dev            # 浏览器里看到界面
npm run test           # 61 个测试全绿
npm run app:build -- --no-bundle   # 编译出 exe
%LOCALAPPDATA%\StarryArchive\target\release\starry-archive.exe   # 双击能开窗口
```

---

## 0. 开工前确认

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10 1809 及以上 / Windows 11，**64 位** |
| 权限 | 需要**管理员**（只有装 Visual Studio Build Tools 这一步要） |
| 磁盘 | 预留 **10 GB**（Build Tools ≈5.5G、Rust ≈1.5G、依赖与编译产物 ≈2G） |
| 网络 | 首次需下载约 6 GB；国内建议先看 [附录 A 镜像](#附录-a国内网络镜像) |
| 时间 | 顺利的话 40～60 分钟，网慢会明显更久 |

---

## 1. 版本对照（重要）

版本不对会出现各种难查的怪问题。以这张表为准（与仓库 `NOTES.md` 记录的主工作机一致）：

| 组件 | 版本 | 用途 |
| --- | --- | --- |
| Git | 2.56 | 拉代码 |
| Node.js | 26.13（自带 npm 11.20） | 前端构建、跑测试 |
| Rust（rustc / cargo） | 1.100 | Tauri 后端 |
| Visual Studio Build Tools 2022 | 含 MSVC v143 + Windows 11 SDK | Rust 的链接器 |
| WebView2 运行时 | 任意较新版本 | 应用窗口（Win11 自带） |

最容易踩的坑：**Node 版本太低**。项目的测试直接运行 `.ts` 文件，靠 Node 的「类型剥离」能力，需要 Node 22.6 以上；用 Node 18 / 20 会直接报错。

---

## 2. 安装 Git 2.56

1. 打开 <https://git-scm.com/download/win>（下载会自动开始）。
2. 双击安装包，**一路点「下一步」用默认值**即可。
3. 装完后新开一个 PowerShell 窗口验证：

```powershell
git --version
# 期望：git version 2.56.x.windows.1
```

---

## 3. 安装 Node.js 26.13

有两种装法，任选一种。

**装法一：安装包（推荐给新手）**

1. 打开 <https://nodejs.org/dist/v26.13.0/>，选 `node-v26.13.0-x64.msi`。
2. 双击，一路默认，勾选「Add to PATH」。
3. 验证：

```powershell
node -v    # 期望 v26.13.0
npm -v     # 期望 11.20.x
```

**装法二：免安装 zip**

1. 下载 `node-v26.13.0-win-x64.zip`，解压到比如 `C:\tools\node-v26.13.0`。
2. 把 `C:\tools\node-v26.13.0` 加进「系统属性 → 环境变量 → 用户变量 Path」。
3. 重新打开 PowerShell 后同样验证。

> 装完 Node 后，`npm` 命令能用就行。不要用 `pnpm` 或 `yarn` —— 仓库用 `package-lock.json`。

---

## 4. 安装 Visual Studio Build Tools 2022

Rust 在 Windows 上需要微软的链接器（`link.exe`）和 Windows SDK，这一项**只能用管理员装**。

**图形界面装法**

1. 下载 <https://aka.ms/vs/17/release/vs_BuildTools.exe>。
2. 双击运行，允许管理员权限。
3. 在「工作负荷」页勾选 **「使用 C++ 的桌面开发」**（Visual Studio Build Tools 2022）。
4. 右侧「安装详细信息」确认至少包含：
   - MSVC v143 - VS 2022 C++ x64/x86 生成工具
   - Windows 11 SDK（10.0.26100 或相近版本）
5. 点「安装」，等它下载安装完（约 5.5 GB，20～40 分钟）。**装完不必重启**，但建议重启一次。

**命令行装法**（效果相同，适合想一次跑完的人）

```powershell
$exe = "$env:TEMP\vs_BuildTools.exe"
Invoke-WebRequest https://aka.ms/vs/17/release/vs_BuildTools.exe -OutFile $exe
Start-Process $exe -ArgumentList '--quiet','--wait','--norestart','--add','Microsoft.VisualStudio.Workload.VCTools','--includeRecommended' -Verb RunAs -Wait
```

**验证**（路径里的版本号可能略有不同，能查到即可）：

```powershell
Get-ChildItem "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe"
Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin\*\x64\rc.exe"
```

两条都有输出，就说明编译和资源两个工具齐了。

---

## 5. 安装 Rust 1.100

1. 打开 <https://rustup.rs>，下载 `rustup-init.exe`。
2. 双击运行。提示 `Default host triple` 时确认是 `x86_64-pc-windows-msvc`，直接回车选 **1) Proceed with standard installation**。
3. 装完**新开** PowerShell（让 PATH 生效），验证：

```powershell
rustc --version    # 期望 rustc 1.100.x
cargo --version    # 期望 cargo 1.100.x
```

> 顺序建议：**先装第 4 步的 Build Tools，再装 Rust**。反过来的话 rustup 会提示
> `installing msvc toolchain without its prerequisites`——这只是警告，等 Build Tools 装完就好了。

---

## 6. 获取代码

```powershell
cd D:\code            # 换成你想放的目录；路径建议纯英文，含中文一般也能用
git clone https://github.com/Starsky227/starry-archive.git
cd starry-archive
```

---

## 7. 安装前端依赖

```powershell
npm ci
```

`npm ci` 会严格按 `package-lock.json` 装，保证和主工作机一致（`npm install` 也行，但可能改动锁文件）。

如果卡住或报 `EPERM`，看 [附录 A](#附录-a国内网络镜像) 和 [常见故障](#12-常见故障速查)。

---

## 8. 第一次验证：改代码、看界面

```powershell
npm run dev
```

浏览器打开 <http://localhost:1420>，能看到星空档案馆界面就说明前端链路通了。
这份模式没有文件读写和最近列表（新建档案只在内存里），**不需要 Rust**，日常改界面用这个最快。
改 `src/` 下的文件，浏览器会热更新。按 `Ctrl+C` 停掉。

这一步通了，你就已经处于「可以编程」的状态了。

---

## 9. 跑测试

```powershell
npm run test
```

期望输出 `pass 61`（数字随版本增长）。

> 在受限环境（沙箱、某些 CI 容器）里可能报 `spawn EPERM`，这是 Node 测试跑多进程被拦。
> 改成单进程即可：
> ```powershell
> node --test --test-isolation=none "src/domain/*.test.ts" "src/ui/*.test.ts"
> ```

---

## 10. 编译桌面版（第一次会很慢）

```powershell
npm run app:build -- --no-bundle
```

这条命令会：先用 `tsc` 检查类型、`vite` 打包前端，再用 cargo 编译 Rust（首次要下载约 100 MB 依赖并编译全部 crate，**5～15 分钟**），最后把 exe 放到：

```
%LOCALAPPDATA%\StarryArchive\target\release\starry-archive.exe
```

**双击它**，应该弹出「星空档案馆」窗口。

**为什么要 `-- --no-bundle`**：不加的话还会打 NSIS 安装包，第一次会额外下载 NSIS 工具，慢很多。
需要安装包时用：

```powershell
node scripts/tauri.mjs build --bundles nsis
```

产物在同目录的 `bundle\nsis\StarryArchive_<版本>_x64-setup.exe`。

### 关于产物目录

`package.json` 里的 `app:build` 走 `scripts/tauri.mjs`，它会把 `CARGO_TARGET_DIR` 指到
`%LOCALAPPDATA%\StarryArchive\target`，**故意不放在工作区里**——原因见附录 B。

**项目约定：每次改完代码都刷新一次 release exe**，方便立刻点开试用：

```powershell
npm run app:build -- --no-bundle
```

---

## 11. 日常命令

| 想做什么 | 命令 |
| --- | --- |
| 浏览器里调界面 | `npm run dev` |
| 跑测试 | `npm run test` |
| 编译出 exe（便携） | `npm run app:build -- --no-bundle` |
| 出安装包 | `node scripts/tauri.mjs build --bundles nsis` |
| 只更新前端产物 `dist/` | `npm run build`（exe 不会变！） |
| 桌面窗口热更新调试 | `npm run app:dev`（需要 Rust） |

---

## 12. 常见故障速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `link.exe` not found / `error: linker link.exe not found` | 没装 Build Tools，或装的时候没勾 C++ 工作负荷 | 回到第 4 步，重跑安装器勾上「使用 C++ 的桌面开发」 |
| `LNK1104: 无法打开文件 ...\Temp\lnkXXXX.tmp` | `TEMP`/`TMP` 指向了不可写的目录 | `$env:TEMP="D:\tmp"; $env:TMP=$env:TEMP` 后重试 |
| 编译完双击 exe，窗口闪一下就没了 | exe 放在权限/完整性标签特殊的目录（如某些同步盘、沙箱工作区） | 把 exe 复制到普通目录（如 `D:\apps\`）再双击 |
| `cargo` 一直卡在 `Updating crates.io index` 或超时 | crates.io 直连不通 | 配镜像，见附录 A |
| `npm` 报 `EPERM ... npm-cache` | 缓存目录不可写 | `npm config set cache D:\npm-cache` |
| `npm run test` 报 `spawn EPERM` | 受限环境禁止子进程管道 | 加 `--test-isolation=none`（见第 9 步） |
| PowerShell 提示「因为在此系统上禁止运行脚本」 | 执行策略是 Restricted | `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`，或只对当前窗口 `Set-ExecutionPolicy -Scope Process Bypass` |
| 自己写的 `.ps1` 里中文变乱码、报语法错 | PowerShell 5.1 按 GBK 读无 BOM 的 UTF-8 | 用「UTF-8 带 BOM」保存脚本；或用 PowerShell 7 |
| `npm run dev` 端口被占 | 1420 被别的程序用着 | 关掉占用的程序，或 `npm run dev -- --port 1421` |

---

## 附录 A：国内网络镜像

在**当前 PowerShell 窗口**里设置（只对本次有效，不写系统配置）：

```powershell
# Node 安装包 / 源码
# 把下载链接换成：https://npmmirror.com/mirrors/node/v26.13.0/node-v26.13.0-win-x64.zip

# Rust 工具链
$env:RUSTUP_DIST_SERVER = "https://mirrors.ustc.edu.cn/rust-static"
$env:RUSTUP_UPDATE_ROOT = "https://mirrors.ustc.edu.cn/rust-static/rustup"

# crates.io 依赖：新建 %USERPROFILE%\.cargo\config.toml（`.cargo` 文件夹没有就先建）
# 用记事本保存成 UTF-8（不要带 BOM），内容：
#
#   [source.crates-io]
#   replace-with = "rsproxy"
#
#   [source.rsproxy]
#   registry = "sparse+https://rsproxy.cn/index/"
#
# 也可以一条命令写入：
$cfg = "$env:USERPROFILE\.cargo\config.toml"
New-Item -ItemType Directory -Force (Split-Path $cfg) | Out-Null
@'
[source.crates-io]
replace-with = "rsproxy"

[source.rsproxy]
registry = "sparse+https://rsproxy.cn/index/"
'@ | Set-Content -LiteralPath $cfg -Encoding ascii

# npm 也可以换源（可选；会改 package-lock 里的地址，不推荐长期用）
# npm config set registry https://registry.npmmirror.com
```

Git 若拉不动（`Could not resolve host: github.com`），可以用加速前缀克隆：

```powershell
git clone https://ghproxy.net/https://github.com/Starsky227/starry-archive.git
```

然后让仓库继续走加速通道（`origin` 仍显示真实地址）：

```powershell
cd starry-archive
git remote set-url origin https://github.com/Starsky227/starry-archive.git
git config url."https://ghproxy.net/https://github.com/".insteadOf "https://github.com/"
```

---

## 附录 B：exe 启动失败（0x800700AA）

`tauri.conf.json` / `scripts/README.md` 里提到过：**exe 放在某些目录里会启动失败**，
Windows 事件日志里是 `0x800700AA`（`E_ACCESSDENIED` 的一种表现），窗口根本不出来。

原因是这些目录（例如 DSH 的工作区目录、部分沙箱/同步目录）带有低完整性标签或额外的
ACL 授权项，WebView2 在里面初始化会失败。**同一个 exe 换到普通目录就能跑。**

所以项目约定：源码留在工作区，**编译产物放 `%LOCALAPPDATA%\StarryArchive\target`**，
`scripts/tauri.mjs` 已经替你处理好了。如果你手动改了 `CARGO_TARGET_DIR`，记得别指回
一个「特殊目录」。

---

## 附录 C：在 AI 代理 / 沙箱环境里工作

如果你让 AI 代理在受限沙箱里工作，它会遇到三个额外限制（普通人工操作不受影响）：

1. **构建目录必须在工作区内**。沙箱只允许写工作区，`node.exe` 往往还被单独限制，
   导致 `node → tauri CLI → cargo` 整条链都写不了外面——**提权也绕不过**。
   做法：把 `CARGO_TARGET_DIR` 指到工作区内的一个目录（如 `.build\target`）。
2. **exe 要复制出去再运行**（见附录 B），复制到 `%LOCALAPPDATA%` 之类的位置。
3. **链接器临时目录要显式设置**。提权执行时 `TEMP` 可能丢失，`link.exe` 会去写不可写的
   用户 Temp 根目录，报 `LNK1104`。做法：`$env:TEMP = "$PWD\.build\tmp"`。

---

## 完成检查表

- [ ] `git --version` → 2.56.x
- [ ] `node -v` → v26.13.x
- [ ] `npm -v` → 11.20.x
- [ ] `rustc --version` / `cargo --version` → 1.100.x
- [ ] `link.exe`、`rc.exe` 都能找到
- [ ] `npm run dev` 能看到界面
- [ ] `npm run test` 全绿
- [ ] `npm run app:build -- --no-bundle` 出 exe，双击能开窗口

全勾上就说明这台机器已经可以正常开发了。
