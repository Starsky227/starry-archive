# scripts —— 构建与打包脚本

只有一个文件 `tauri.mjs`：**把编译产物放到工作区之外**，再转调 Tauri CLI。

## `tauri.mjs` 做了什么

```powershell
node scripts/tauri.mjs dev            # = npm run app:dev
node scripts/tauri.mjs build          # = npm run app:build
node scripts/tauri.mjs build --bundles nsis   # 只出 Windows 安装包
```

1. 读 `LOCALAPPDATA`（缺失时退回 `TEMP`、再退回当前目录），拼出 `%LOCALAPPDATA%\StarryArchive\target`。
2. 如果环境里已经有 `CARGO_TARGET_DIR`，就用它，不再覆盖。
3. 用当前 Node 执行 `node_modules/@tauri-apps/cli/tauri.js`，参数原样透传。
4. 子进程 `stdio: "inherit"`，退出码原样返回。

## 为什么要有这层包装

这台机器上，**放在工作区目录里的 exe 启动时 WebView2 会初始化失败**（`HRESULT 0x800700AA`，事件日志 `0xc0000409`）。工作区目录带 DSH 的低完整性标签和沙箱能力 ACE，同一个 exe 换到普通目录就能跑，而 `icacls /setintegritylevel` 在受限令牌下也改不动标签。

所以源码留在工作区里开发，`CARGO_TARGET_DIR` 指到工作区外，两边都满足。细节与排查过程见根目录 `NOTES.md`。

## 产物位置

| 命令 | 产物 |
| --- | --- |
| `npm run app:dev` | 直接起开发窗口（热更新） |
| `npm run app:build -- --no-bundle` | `%LOCALAPPDATA%\StarryArchive\target\release\starry-archive.exe`（便携版） |
| `node scripts/tauri.mjs build --bundles nsis` | 同上目录下的 `bundle\nsis\*.exe` 安装包 |

## 注意

- 重建前先确认 `starry-archive.exe` 没在运行，否则链接会失败。
- 只跑 `npm run build` 只更新 `dist/`，exe 里仍是旧前端；要出新 exe 必须走 `app:build`。
- 项目约定：**每次代码改动后都刷新一次 release exe**（不打包、不安装）。

## 待办

- [ ] 增加一个 `npm run release:prepare`，一次性完成「前端构建 + 便携 exe + NSIS 安装包 + 版本号一致性检查」。
- [ ] 版本号目前散落在 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 三处，缺一个统一校验脚本。

## 自动更新发布

`bundle.createUpdaterArtifacts` 已开启，NSIS 构建会给安装包生成 `.exe.sig`：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY="$env:USERPROFILE\.tauri\starry-archive.key"
node scripts/tauri.mjs build --bundles nsis
```

- 公钥已写在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`；私钥只在本机仓库外，**不能丢**。
- 发布时在 GitHub release 里除了 installer/portable，还要上传 `latest.json`；其中 `platforms["windows-x86_64"].url` 指向本次签名的 NSIS 安装包，`signature` 填 `StarryArchive_<版本>_x64-setup.exe.sig` 的内容。
- 应用检查更新的端点是 `https://github.com/Starsky227/starry-archive/releases/latest/download/latest.json`；没有 `latest.json` 的新版本无法被自动更新器发现。
- 从 0.4.3 起才支持应用内自动更新；0.4.2 及更早版本需要手动安装一次 0.4.3。
