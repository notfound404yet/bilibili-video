import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { createBilibiliSource } from '../src/video-index/adapters/bilibili-source.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function localBinary(relativePath) {
  const candidate = join(PACKAGE_ROOT, relativePath);
  return existsSync(candidate) ? candidate : null;
}

function packageBinary(packageName, relativePath) {
  try {
    const pkg = require(packageName);
    const candidate = typeof pkg === 'string' ? pkg : pkg?.path;
    if (candidate && existsSync(candidate)) return candidate;
  } catch {
    // 依赖未安装时继续使用本地路径与 PATH 回退。
  }
  return localBinary(relativePath);
}

export function resolveRuntime(env = process.env) {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const ffmpeg = env.KIMI_FFMPEG_PATH || env.DSH_FFMPEG_PATH
    || packageBinary('ffmpeg-static', 'node_modules/ffmpeg-static/ffmpeg.exe')
    || localBinary(`tools/ffmpeg/bin/ffmpeg${suffix}`) || 'ffmpeg';
  const ffprobe = env.KIMI_FFPROBE_PATH
    || packageBinary('ffprobe-static', 'node_modules/ffprobe-static/bin/win32/x64/ffprobe.exe')
    || localBinary(`tools/ffmpeg/bin/ffprobe${suffix}`) || 'ffprobe';
  const ytdlp = env.KIMI_YTDLP_PATH || env.DSH_YTDLP_PATH
    || localBinary(`.venv/Scripts/yt-dlp${suffix}`)
    || localBinary('.venv/bin/yt-dlp') || 'yt-dlp';
  const whisperPython = env.KIMI_WHISPER_PYTHON || env.DSH_WHISPER_PYTHON
    || localBinary(`.venv/Scripts/python${suffix}`)
    || localBinary('.venv/bin/python') || 'python';
  const indexRoot = env.KIMI_SENSE_VIDEO_INDEX
    || join(env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'), 'sense-now', 'video-index');
  return { ffmpeg, ffprobe, ytdlp, whisperPython, indexRoot };
}

export function createAttachmentContext(attachmentDir) {
  mkdirSync(attachmentDir, { recursive: true });
  let sequence = 0;
  return {
    attachments: {
      async saveImage({ data, name }) {
        sequence += 1;
        const safeName = String(name || 'frame.png').replace(/[^a-zA-Z0-9._-]/g, '_');
        const path = join(attachmentDir, `${process.pid}-${sequence}-${safeName}`);
        writeFileSync(path, data);
        return path;
      },
    },
  };
}

export function createKimiVideoTool(options = {}) {
  const runtime = { ...resolveRuntime(), ...(options.runtime || {}) };
  if (isAbsolute(runtime.ffmpeg)) {
    process.env.PATH = `${dirname(runtime.ffmpeg)}${delimiter}${process.env.PATH || ''}`;
  }
  if (!process.env.DSH_WHISPER_ENABLED && existsSync(runtime.whisperPython)) {
    process.env.DSH_WHISPER_ENABLED = '1';
  }
  process.env.DSH_WHISPER_PYTHON = runtime.whisperPython;
  if (!process.env.DSH_WHISPER_MODEL && options.model) {
    process.env.DSH_WHISPER_MODEL = options.model;
  }
  const rootDir = options.rootDir || runtime.indexRoot;
  const attachmentDir = options.attachmentDir || join(rootDir, '_attachments');
  return createVideoIndexTool({
    rootDir,
    ffmpegPath: runtime.ffmpeg,
    ctx: createAttachmentContext(attachmentDir),
    log: (message) => process.stderr.write(`[sense-now-kimi] ${message}\n`),
    adapters: {
      ffprobePath: runtime.ffprobe,
      bilibiliSource: createBilibiliSource({ ytdlpPath: runtime.ytdlp }),
      ...(options.adapters || {}),
    },
  });
}

export function withLocalImages(result, rootDir) {
  const images = new Set(result.images || []);
  const units = [
    ...(result.meta?.visualEvidence || []),
    ...(result.meta?.units || []),
  ];
  const root = resolve(rootDir);
  for (const unit of units) {
    const ref = unit?.imageRef;
    if (typeof ref !== 'string' || !isAbsolute(ref)) continue;
    const path = resolve(ref);
    const rel = relative(root, path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (existsSync(path)) images.add(path);
  }
  const list = [...images].slice(0, 4);
  if (list.length) result.images = list;
  return result;
}

function commandVersion(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  return {
    command,
    ok: !result.error && result.status === 0,
    version: String(result.stdout || result.stderr || '').trim().split(/\r?\n/)[0] || null,
    error: result.error?.message || (result.status && result.stderr?.trim()) || null,
  };
}

function doctor(runtime) {
  const checks = {
    ffmpeg: commandVersion(runtime.ffmpeg, ['-version']),
    ffprobe: commandVersion(runtime.ffprobe, ['-version']),
    ytdlp: commandVersion(runtime.ytdlp, ['--version']),
    fasterWhisper: commandVersion(runtime.whisperPython, ['-c', 'import faster_whisper; print(faster_whisper.__version__)']),
  };
  const ok = Object.values(checks).every((check) => check.ok);
  return {
    text: ok ? 'Kimi 视频理解运行时已就绪。' : '运行时检查未全部通过，请查看 checks。',
    meta: { ok, indexRoot: runtime.indexRoot, checks },
  };
}

function usage() {
  return [
    '用法：node kimi/video-index.mjs <action> [JSON参数]',
    '示例：node kimi/video-index.mjs index "{\\"url\\":\\"https://www.bilibili.com/video/BV...\\"}"',
    '查询：node kimi/video-index.mjs query "{\\"videoKey\\":\\"...\\",\\"question\\":\\"这个视频讲了什么\\"}"',
    '检查：node kimi/video-index.mjs doctor',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const [action = 'help', json = '{}'] = argv;
  const runtime = resolveRuntime();
  if (action === 'help' || action === '--help' || action === '-h') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (action === 'doctor') {
    const result = doctor(runtime);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.meta.ok) process.exitCode = 1;
    return;
  }
  let args;
  try {
    args = JSON.parse(json);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ text: `JSON 参数无效：${error.message}`, meta: { ok: false } })}\n`);
    process.exitCode = 2;
    return;
  }
  args.action = action;
  if (action === 'index') {
    if (args.execution === 'background') {
      process.stdout.write(`${JSON.stringify({ text: 'CLI 请使用 execution:sync；长任务由 Kimi 的 Bash 后台任务托管。', meta: { ok: false, reason: 'background_use_bash' } })}\n`);
      process.exitCode = 2;
      return;
    }
    args.execution = 'sync';
    if (args.url) {
      args.source = 'bilibili';
      if (args.cacheMedia === undefined) args.cacheMedia = true;
    }
    if (args.analysisPolicy === undefined) {
      args.analysisPolicy = { asr: { mode: 'fallback' } };
    }
  }
  const tool = createKimiVideoTool({ runtime });
  try {
    const result = withLocalImages(await tool.execute(args), runtime.indexRoot);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ text: `执行失败：${error.message}`, meta: { ok: false, error: error.message } })}\n`);
    process.exitCode = 1;
  } finally {
    await tool.engine.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
