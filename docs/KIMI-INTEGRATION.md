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
- `scripts/bilibili_access.py`：公开评论、评论备用接口、二维码登录与高清格式预检；
- `test/`：上游与 Kimi 集成测试；
- `tests/test_bilibili_access.py`：登录与访问层测试。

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

- 公开视频和评论优先匿名访问。
- 二维码登录仅用于受限内容，且必须由用户主动发起；二维码生成与登录轮询已实现，实际扫码效果需在用户账号上验证。
- 支持 `scripts/bilibili_access.py qr --wait` 扫码登录，也支持 `formats --browser edge` 使用浏览器 Cookie；浏览器数据库锁定或不支持 ABE 时改用二维码。
- 登录后可用 `formats --cookie-file <路径>` 将私有 Cookie 接入实际视频格式检测，不经过其他服务。
- Cookie、SESSDATA、bili_jct、API Key、登录状态不得写入本仓库、回答、日志或发布 ZIP。
- 登录凭据只能放在用户私有凭据目录，默认 `~/.kimi-code/credentials/`。
- 浏览器 Cookie 由 yt-dlp 直接读取时，不得复制到发布目录。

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
- ASR 可能存在同音错字，视觉模型只能分析抽取到的画面，不能声称连续看完了整段视频。
- KimiWork 等其他客户端不一定识别 `agents/*.md`，需要单独适配宿主插件接口。

## 测试

```bash
npm test
node --check kimi/video-index.mjs
node scripts/install-kimi.mjs --check
node kimi/video-index.mjs doctor
```
