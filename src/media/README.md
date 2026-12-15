# src/media — 图片资产

把用户选的图片文件变成可以直接内嵌进 `.stararchive` 的 `ImageAsset`。

## 接口

| 函数 | 说明 |
| --- | --- |
| `pickImageAsset(maxSize)` | 弹系统文件选择器；取消返回 `null`；返回 `{id,data,width,height,name}` |
| `imageAssetFromFile(file, maxSize)` | 把 `File` 画进 canvas，按长边缩放，输出 WebP data URL |
| `loadImageElement(dataUrl)` | 载入 data URL，供地图 PNG 导出重绘 |
| `downloadBlob(blob, fileName)` | 浏览器预览模式下的下载兜底 |

## 约束

- 条目图片长边上限 **2000px**，地图底图 **4096px**；单文件上限 30 MB。
- 统一编码成 `image/webp`（quality 0.92），保留透明通道；存档里的 `data` 必须以 `data:image/` 开头。
- 不存外部路径：图片完全内嵌，`.stararchive` 仍是单文件；代价是大图会明显增大存档。
- 导入时去掉 EXIF/元数据（canvas 重新编码）。
- 条目图片在正文里按行内原子图片显示（`spans[].imageId`），由 CSS 限制最大宽高；不做文字环绕、裁剪、旋转、拖拽缩放。

## 待办

- [ ] 地图缩放/平移后的裁剪导出。
- [ ] 图片压缩质量/尺寸设置。
