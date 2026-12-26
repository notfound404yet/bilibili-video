import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, label) {
  console.log(`[setup] ${label}`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true, shell: command.endsWith('.cmd') });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || `退出码 ${result.status}`;
    throw new Error(`${label}失败：${detail}`);
  }
}

try {
  run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], '安装项目内 FFmpeg / ffprobe');
} catch (error) {
  console.warn(`[setup] npm 二进制下载失败，改用 gyan.dev 完整构建：${error.message}`);
}
if (!existsSync(resolve(root, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe')) && !existsSync(resolve(root, 'tools', 'ffmpeg', 'bin', 'ffmpeg.exe'))) {
  run('python', ['scripts/install-ffmpeg.py'], '从 gyan.dev 安装完整 FFmpeg / ffprobe');
}


const venv = resolve(root, '.venv');
if (!existsSync(venv)) {
  run('python', ['-m', 'venv', '.venv'], '创建隔离 Python 环境');
}
const python = process.platform === 'win32'
  ? resolve(venv, 'Scripts', 'python.exe')
  : resolve(venv, 'bin', 'python');
run(python, ['-m', 'pip', 'install', 'yt-dlp', 'faster-whisper', 'imageio-ffmpeg'], '安装 yt-dlp / faster-whisper / imageio-ffmpeg');

console.log('[setup] 完成。继续执行：node scripts/install-kimi.mjs && node kimi/video-index.mjs doctor');
