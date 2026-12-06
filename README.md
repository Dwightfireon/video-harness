# vh · 视频制作 Harness

围绕 `article-video` skill（确定性 `renderAt(t)` 渲染引擎）的一层编排 + 本地工作台。
把「找选题 → 写稿做片 → 发布 → 收拾」串成可单独使用、也可串起来跑的四段。

网页界面名为 **映序**；底层命令是 `vh`。

## 这是什么

不是新的渲染器，而是编排层：渲染、生成、TTS、质检仍由 skill 的组件完成，
这里负责串联流程、保存状态、做增量判断与安全检查。

两条设计原则：

- **只编排、不替代** — skill 升级不影响本项目
- **不自动切换渠道** — 模型和渠道始终由本机配置显式决定

写稿执行器可换：`opencode`（默认，带 websearch 和会话续跑）或 `local`（仓库自带离线循环）。
两者返回同一形状，任务记录与工作台不需要知道用的是哪个。

## 安装

需要 **Node.js 22.12+**、**Google Chrome**（安装在 `/Applications/Google Chrome.app`，
版本 ≥ `156.0.8078.73`）、**Python 3**、**ffmpeg / ffprobe**。macOS / Linux。

```bash
git clone git@github.com:Dwightfireon/video-harness.git
cd video-harness
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --ignore-scripts
brew install ffmpeg python3 && pip3 install edge-tts   # macOS
node vh.mjs doctor
```

两个参数都不能省：

- `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` — 渲染只用系统 Chrome，**不要**运行 `playwright install`
- `--ignore-scripts` — 跳过 Playwright / Electron 安装脚本；桌面版需另行安装 Electron

`doctor` 会核对 Node、Chrome、Playwright、ffmpeg、TTS 实际解析到的路径与版本。
**安装依赖不等于环境可用**，以 doctor 输出为准。可选依赖（离线 Kokoro TTS、ASR 模型）按它的提示准备。

```bash
npm test          # 跑完整测试
```

## 快速开始

```bash
node vh.mjs new projects/我的视频
cd projects/我的视频

# 写：原文/材料放 research/，方案.md → 脚本.md → scenes.src.js
node ../../vh.mjs build --estimate    # 生成 scene.html
node ../../vh.mjs measure             # TTS 实测 → timing.json
node ../../vh.mjs go --srt            # 渲染 → 配音 → 字幕
node ../../vh.mjs pack                # 导出交付物
```

也可以只跑工作台：

```bash
node vh.mjs preview      # http://127.0.0.1:8144
```

预览页直接播 `scene.html` 并同步旁白音轨，不渲染 MP4，改稿迭代是秒级的。
`vh go` 结束时输出发布包，但不自动投稿、不冒充人工审阅通过。

## 命令

按用途分组，完整选项用 `node vh.mjs help <命令>`。

**制作**

| 命令 | 说明 |
|---|---|
| `new <目录>` | 新建项目（`--delivery video\|publish-package`、`--visual hybrid-sdf\|dom`） |
| `build` | 生成 scene.html 与必要技术检查（`--estimate` `--audit`） |
| `measure` | 实测旁白时长并回写 timing.json |
| `render` | 渲染（默认安全增量，`--scenes` / `--all` / `--jobs`） |
| `voice` | 混流旁白，可选字幕 |
| `go` | `build → measure → render → voice` 一条龙（`--dry-run` 只出计划） |
| `pack` | 导出交付物（`--reviewed` 才要求审阅记录） |
| `status` / `plan` | 只读查看产物、过期关口、复用原因与资源预算 |

**质量**

| 命令 | 说明 |
|---|---|
| `script-check` | clarity + humanize + pacing 合并体检（零 LLM） |
| `clarity` | 解释质量：术语定义、依赖闭合（`references/clarity.md`） |
| `humanize` | 去 AI 味、去翻译腔、短字幕体检 |
| `visual-fast` | 每场 1 帧秒级硬伤快检（越界/压字幕/裁切/白屏） |
| `quality` | 完整机器检查（默认 strict） |
| `content-review --independent` | 可选模型审稿，**非默认步骤**，仅主动选用时调用 |
| `jitter` | 逐像素确定性 / 停死校验 |

**发布**

| 命令 | 说明 |
|---|---|
| `preview` | 本地工作台，发布台在页面顶部 |
| `publish-check` | 只读检查发布文案必填项与占位符 |
| `refs` | 把 claims.json 的来源追加到简介（只排版，不核证链接） |
| `cover` | 三比例封面 + 320px 缩略图 |
| `subtitles` | 只导出 SRT |

**收拾**

| 命令 | 说明 |
|---|---|
| `prune` | 清理可再生的渲染帧 / TTS 缓存，保留素材与依据 |
| `publish-done` | 打包并清缓存 |
| `rm <目录>` | 移入回收站（彻底删除须显式确认） |

**自动化**

| 命令 | 说明 |
|---|---|
| `schedule` | 选题队列与定时开关（默认全关，不派发） |
| `automation` | 配置无人值守制作（不调用模型） |
| `workflow` | 内容优先（默认）或主动审校 |
| `runner` | 切换写稿执行器 |
| `provider` / `key` | 选择渠道、录入密钥（写入项目外的私有文件） |

## 配置与数据

**凭证**（都在仓库外，权限 600）：

- B 站登录：`~/.config/video-harness/bilibili.json`
- API Key：`~/.config/video-harness/credentials.json`
- 渠道设置：`~/.config/video-harness/providers.json`

**运行数据**（在仓库内，已被 `.gitignore` 排除）：`projects/` `out/` `dist/` `schedule.json`

密钥只写本机私有文件，不进项目、不进日志、不回显。

## 主要设计

- **增量与安全复用** — 按「哪几场变了」重渲，输入变化或缓存不完整时拒绝复用旧帧
- **内容优先** — 默认流程是「理解来源 → 写完整旁白 → 简洁画面 → 必要技术检查」，
  形式诊断与模型审稿都不作为默认前置
- **如实记录** — 未运行的检查记 `not-run` 而非通过；暂停不写成完成；
  上传 100% 不等于稿件已提交
- **不自动发布** — 自动发布须显式启用，默认关闭；结果未知时停住等人工核对

## 文档

- [SDF 场景接口](docs/sdf-scene-api.md) — 按场混合 WebGL2 / DOM 画面
- [无人值守制作](docs/unattended-production.md) — 自动推进的范围与边界
- [工作台前后端](docs/workbench-production.md) — 页面、接口与状态
- [发布台](desk/README.md) — B 站投稿的协议与编排
- [解释质量规范](references/clarity.md) / [画面质量手册](references/quality.md)
- [旁白默认配置](docs/narration-defaults-2026-11-11.md)

`docs/` 下按日期归档的其余文件是开发过程记录，供追查具体决策时查阅，不是使用手册。

## 边界

- 只适配 macOS / Linux，Windows 未专门适配
- 发布只支持 B 站，无多平台配置
- 机器检查通过**不等于**讲清楚了、看过或听过；语义是否成立仍需人工判断
- 代码和测试全绿不证明任意文章都能自动达到手工样片质量
