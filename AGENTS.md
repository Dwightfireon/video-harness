# 视频项目

按用户指定的项目范围工作，以实际产物说明完成情况。

## 默认配音配置

- 遵循 `assets/voice-defaults.json`：使用 Edge TTS 女声 **`zh-CN-XiaoxiaoNeural`**（`preset: xiaoxiao-125-v1`），语速 `1.25`（`+25%`），停顿参数 `tail: 0.15s`、`gap: 0.20s`、`sceneBeat: 0.35s`。

## 原生 Swift / CoreGraphics 渲染纪律（防闪帧与串帧）

- 严禁在单个进程内使用 `DispatchQueue.concurrentPerform` 或多线程并发调用 `CoreGraphics` / `CoreText` 绘制视频帧（macOS 底层存在线程不安全的全局绘图状态，会导致随机单帧描边/网格闪烁或跨帧串色）。
- 如需加速渲染，必须采用**单进程单线程**或**多进程分段隔离**（每个子进程独立渲染各自帧区间，最后用 `ffmpeg -f concat -c copy` 无损拼接）。
- 每帧渲染前必须显式 `ctx.clear(...)` 清空画布；使用 `CGContext.drawRadialGradient` 时必须设置 `startRadius: 0` 并传入 `[.drawsBeforeStartLocation, .drawsAfterEndLocation]`，防止复用缓冲区时中心残留旧帧像素。
