/**
 * 图片导入与尺寸归一化。
 *
 * 图片直接以 data URL 存进 `.stararchive`，所以导入时先缩到合理尺寸并统一编码，
 * 避免一张手机照片就把存档撑到几十 MB。地图底图允许更大（导出 PNG 要有细节）。
 */

import { newId } from "../domain/mutations.ts";
import type { ImageAsset } from "../domain/types.ts";

const INLINE_MAX_SIZE = 2000;
const MAP_MAX_SIZE = 4096;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/bmp";

export { INLINE_MAX_SIZE, MAP_MAX_SIZE };

/** 载入 data URL 为可绘制的图片。 */
export function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("图片解码失败"));
    image.src = dataUrl;
  });
}

/** 用 canvas 缩放/重新编码一张图片。`maxSize` 是长边上限。 */
export async function imageAssetFromFile(
  file: File,
  maxSize: number,
): Promise<ImageAsset> {
  if (file.size > MAX_FILE_BYTES) {
    throw new Error("图片超过 30 MB，请先压缩后再插入。");
  }
  if (!file.type.startsWith("image/")) {
    throw new Error("这个文件不是图片。");
  }

  const url = URL.createObjectURL(file);
  try {
    const image = await loadImageElement(url);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (width <= 0 || height <= 0) throw new Error("图片尺寸无效。");

    const scale = Math.min(1, maxSize / Math.max(width, height));
    const outWidth = Math.max(1, Math.round(width * scale));
    const outHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = outWidth;
    canvas.height = outHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建图片画布。");
    context.drawImage(image, 0, 0, outWidth, outHeight);

    const data = canvas.toDataURL("image/webp", 0.92);
    if (!data.startsWith("data:image/")) throw new Error("图片编码失败。");

    return {
      id: newId("img"),
      data,
      width: outWidth,
      height: outHeight,
      name: file.name || "图片",
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 弹出系统文件选择器并返回一张归一化后的图片。
 * 取消返回 null；读取/解码失败会抛错，由调用方提示。
 */
export function pickImageAsset(
  maxSize: number = INLINE_MAX_SIZE,
): Promise<ImageAsset | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ACCEPT;
    input.style.position = "fixed";
    input.style.left = "-9999px";
    input.style.top = "0";

    let settled = false;
    const finish = (value: ImageAsset | null, error?: unknown): void => {
      if (settled) return;
      settled = true;
      input.remove();
      if (error) reject(error);
      else resolve(value);
    };

    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      void imageAssetFromFile(file, maxSize).then(
        (asset) => finish(asset),
        (error: unknown) => finish(null, error),
      );
    });
    input.addEventListener("cancel", () => finish(null));

    document.body.append(input);
    input.click();
  });
}

/** 浏览器/调试用：把 Blob 存成下载文件。 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
