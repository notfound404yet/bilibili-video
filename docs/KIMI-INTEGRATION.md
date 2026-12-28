# bilibili-video：Kimi Code 集成与发布说明

## 这是什么

`bilibili-video` 是一个 Kimi Code 视频理解子代理。它接收 B 站 BV 链接或本地视频，下载并分析公开视频、字幕/ASR、真实视频帧和评论，再生成带时间戳的回答或学习材料。

它不是单一提示词文件，而是由以下部分组成：

- `kimi/agents/bilibili-video.md`：子代理注册与工具约束；
- `kimi/video-index.mjs`：Kimi 与视频索引引擎的桥接器；
- `src/video-index/`：Sense Now 上游视频索引引擎；
- `scripts/install-kimi.mjs`：把子代理安装到 Kimi Code；
- `scripts/setup-kimi.mjs`：隔离安装依赖并处理 npm 下载失败；
- `scripts/install-ffmpeg.py`：提供 gyan.dev 完整 FFmpeg 备用构建；
- `scripts/bilibili_access.py`：公开评论、评论备用接口、浏览器优先/二维码备用登录与 1080p 高清格式预检；
- `test/`：上游与 Kimi 集成测试；
- `tests/test_bilibili_access.py`：登录与访问层测试（Cookie 策略、回退、脱敏、1080p 预检）。

本包不包含课程视频、索引缓存、Cookie、API Key、账号配置或用户笔记。

## 环境要求

- Node.js 20 或更高版本；
- Kimi Code CLI，支持 `~/.kimi-code/agents/` 注册子代理；
- FFmpeg / ffprobe；
- yt-dlp（处理 B 站视频时）；
- faster-whisper（没有现成字幕时）；
- 能访问 B 站公开视频和评论接口；
- 可选：Sense Now、Python 视频处理组件。

默认推荐 `deepseek/deepseek-flash` 的 `effort = "high"`，并在模型配置中保留 `off_effort = "none"` 作为备用。其他模型必须具备 `thinking` 能力和对应档位，不能直接假设都有 high。

## 安装

在本仓库根目录运行：

```bash
npm run setup
node scripts/install-kimi.mjs
node scripts/install-kimi.mjs --check
node kimi/video-index.mjs doctor
```

`npm run setup` 会把 FFmpeg / ffprobe 放进项目 `node_modules` 或 `tools/ffmpeg`，把 yt-dlp、faster-whisper 和 imageio-ffmpeg 放进项目 `.venv`，不修改系统 Python，也不安装全局依赖。npm 二进制下载失败时，会改用 gyan.dev 的完整 FFmpeg 构建；若该站点也不可达，需要开启代理后重试。

安装脚本会把 `kimi/agents/bilibili-video.md` 复制到：

```text
<KIMI_CODE_HOME>/agents/bilibili-video.md
```

`KIMI_CODE_HOME` 未设置时，默认是 `~/.kimi-code`。安装时会按当前仓库路径生成正确的桥接地址，不需要手动修改路径。

可以用临时目录验证安装，不会覆盖现有子代理：

```bash
KIMI_CODE_HOME=/tmp/bilibili-video-test node scripts/install-kimi.mjs
```

## 使用

在主 Kimi Code 会话中直接说：

> 使用 bilibili-video 子代理分析 https://www.bilibili.com/video/BVxxxxxxxxx，整理课程内容并给出时间戳。

也可以直接调用桥接器：

```bash
node kimi/video-index.mjs index '{"url":"https://www.bilibili.com/video/BVxxxxxxxxx","cacheMedia":true,"analysisPolicy":{"asr":{"mode":"fallback"}}}'
node kimi/video-index.mjs query '{"videoKey":"bilibili:BVxxxxxxxxx:p1","question":"这节课主要讲了什么？","mode":"deep"}'
```

`query` 支持 `deep`、`time`、`visual`、`multimodal` 等模式。图片需要放大时，单独执行 `zoom`，不要把 zoom 当作 query 字段。

## 隐私与登录

- **默认优先本机浏览器 Cookie**：经 yt-dlp `--cookies-from-browser` 读取已有登录态（Windows 先试 Edge，再 Chrome / Firefox；其他平台按各自默认顺序）。这不是网页自动登录。可用 `DSH_BILIBILI_BROWSER`（兼容 `KIMI_BILIBILI_BROWSER`、`BILIBILI_BROWSER`）覆盖或设为 `off` 关闭，也可在选项中传 `cookiesFromBrowser: false` 或命令行加 `--no-browser`。
- **显式文件优先**：传入 `cookiesFile` 或 `--cookie-file <路径>` 时只使用该文件，不检查浏览器；文件缺失时直接报错并提示二维码登录。
- **二维码登录备用**：浏览器不可用或无有效登录时提示并支持 `python scripts/bilibili_access.py login --wait`（别名 `browser-or-qr --wait`，兼容原 `qr --wait`）扫码；登录成功写入 `~/.kimi-code/credentials/bilibili-cookies.txt`（受 `KIMI_CODE_HOME` 控制）并自动重试格式检测/下载。二维码登录必须由用户主动发起，实际扫码效果需在用户账号上验证。
- **失败回退与有界重试**：浏览器列表全部失败且已存在二维码 Cookie 文件时回退该文件；都没有时报 `BILIBILI_LOGIN_REQUIRED` 并附 `hint` 指导二维码登录。尝试次数限定为浏览器列表 + 可选二维码文件，不做无限重试。
- **1080p 选择与如实报告**：yt-dlp 格式选择 `bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b`，优先原生 1080p 或更高档中最低档；源只有低清时取最高可用档并记录 `quality.below1080p` / `maxAvailableHeight` / `availableHeights`，不把低清冒充高清。
- **敏感信息脱敏**：Cookie 值、`SESSDATA`、`bili_jct`、`DedeUserID*`、`buvid*` 等键值与 `--cookies*` 参数在错误详情、日志、回答与 API 返回中统一脱敏。
- Cookie、SESSDATA、bili_jct、API Key、登录状态不得写入本仓库、回答、日志、索引或发布 ZIP。
- 登录凭据只能放在用户私有凭据目录，默认 `~/.kimi-code/credentials/`。
- 浏览器 Cookie 由 yt-dlp 直接读取，不复制到发布目录；`resolveStreams` descriptor 不携带 Cookie/Authorization 头。

## 与 sense-now 的关系

本发布版源自：

- https://github.com/canyueY/sense-now
- 上游衍生来源：https://github.com/SAOS-3624/dsh-see-now

Kimi 集成的新增内容包括：

- Kimi 子代理注册文件；
- Kimi 视频工具桥接与运行时解析；
- 安装与检查脚本；
- Kimi 专项测试；
- 高清下载、评论备用接口与配置修复说明。

修改内容必须保留在变更记录中。上游引擎及其衍生部分继续使用 **Apache-2.0**，不得改成 MIT 或移除上游许可声明。

## 已知限制

- B 站短链、付费视频、DRM、直播和受限内容可能需要完整链接或有效登录状态。
- 评论接口存在分页和反爬差异，取得数量必须如实报告，不能把空结果当作没有评论。
- 真实本机浏览器 Cookie 读取（含 Edge/Chrome 数据库锁定与 ABE 兼容）、真实 yt-dlp `--cookies-from-browser` 实机行为、真实二维码生成/扫码与真实 B 站 1080p/低清下载未在本机自测，当前由单元测试与注入 runner 覆盖；浏览器 Cookie 不可用时按提示走二维码登录。
- 源视频最高不足 1080p 时只能如实报告低清规格，不放大或冒充高清；付费、DRM、直播等受限内容仍可能无法访问。
- ASR 可能存在同音错字，视觉模型只能分析抽取到的画面，不能声称连续看完了整段视频。
- KimiWork 等其他客户端不一定识别 `agents/*.md`，需要单独适配宿主插件接口。

## 测试

```bash
npm test                                  # 333 项：318 通过、15 跳过、0 失败
python tests/test_bilibili_access.py      # 7 项通过，不读取真实浏览器或凭据
python -m py_compile scripts/bilibili_access.py
node --check kimi/video-index.mjs
node scripts/install-kimi.mjs --check
node kimi/video-index.mjs doctor
```
