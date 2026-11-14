/**
 * 用「工作区之外」的 target 目录来调用 tauri CLI。
 *
 * 为什么要这样：这台机器上，WebView2 在 DSH 工作区目录（带低完整性标签和沙箱
 * 授权项的目录）里初始化会失败，报 HRESULT 0x800700AA；同一个 exe 换个目录就能跑。
 * 把编译产物放到 %LOCALAPPDATA%\StarryArchive\target 下，等于绕开这个坑，
 * 同时源码仍然留在工作区里正常开发。
 *
 * 用法：
 *   node scripts/tauri.mjs dev
 *   node scripts/tauri.mjs build
 *   （也可以自己先设 CARGO_TARGET_DIR 覆盖默认位置）
 */

import { spawn } from "node:child_process";
import { join } from "node:path";

const root = process.cwd();
const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const base = process.env.LOCALAPPDATA || process.env.TEMP || root;
const targetDir = process.env.CARGO_TARGET_DIR || join(base, "StarryArchive", "target");

console.log(`[tauri] CARGO_TARGET_DIR = ${targetDir}`);

const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
});

child.on("exit", (code) => process.exit(code ?? 1));
