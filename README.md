# 星空档案馆

本地离线笔记小工具：打开就能写，关掉不丢，全程不联网。用 Tauri 2 + 原生 TypeScript 构建，界面是一个深空色调的单窗口记事本。

## 现在能干什么

- 左侧笔记列表、搜索（标题 + 正文都搜）、右上角新建
- 编辑标题与正文，**自动保存**（停止输入 0.5 秒后写盘），右下角显示保存状态与时间
- 删除笔记前弹确认框
- `Ctrl + N` 新建笔记，`Ctrl + S` 立即保存，`Enter`（在标题栏）跳到正文
- 侧栏底部直接显示存档文件的完整路径，方便手动备份

## 技术栈

| 层 | 选用 |
| --- | --- |
| 外壳 | Tauri 2（Rust，打包成单个原生窗口） |
| 前端 | Vite 8 + 原生 TypeScript（无框架，依赖尽量少） |
| 存档 | Rust 命令读写 JSON 文件，**先写 `.tmp` 再改名**，避免写一半损坏 |

## 存档在哪

```
%APPDATA%\com.starsky227.archive\notes.json
```

界面左下角也会显示真实路径。想备份就把整个目录里的 `notes.json` 复制走；想恢复就覆盖回去（先退出程序）。

## 目录结构

```
index.html            页面骨架
src/main.ts           界面逻辑：列表、编辑、自动保存、快捷键
src/notes.ts          数据层：类型、存档读写、浏览器降级
src/styles.css        深空主题样式
src-tauri/src/lib.rs  Rust 端：load_notes / save_notes / storage_path
src-tauri/tauri.conf.json  窗口标题、尺寸、打包配置
```

## 开发与构建

需要 Node.js（已装）以及 Rust + 微软 C++ 生成工具（Tauri 的编译前提，**尚未安装**）。

```powershell
npm install          # 装前端依赖
npm run dev          # 只在浏览器里调界面（数据存 localStorage，不需要 Rust）
npm run tauri dev    # 真正的桌面窗口（需要 Rust）
npm run tauri build  # 打包 exe 安装包（需要 Rust）
```

在浏览器预览时 `src/notes.ts` 会自动退化到 `localStorage`，所以没装 Rust 也能先调 UI。

## 隐私

没有任何网络请求，没有统计，没有账号。数据只写在本机 `%APPDATA%` 下。
