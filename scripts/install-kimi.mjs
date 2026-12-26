import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const kimiHome = process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code');
const target = join(kimiHome, 'agents', 'bilibili-video.md');
const templatePath = join(root, 'kimi', 'agents', 'bilibili-video.md');

function render() {
  return readFileSync(templatePath, 'utf8').split('{{ROOT}}').join(root.replace(/\\/g, '/'));
}

if (process.argv.includes('--check')) {
  const installed = existsSync(target) && readFileSync(target, 'utf8') === render();
  console.log(JSON.stringify({ ok: installed, agent: 'bilibili-video', target }, null, 2));
  if (!installed) process.exitCode = 1;
} else {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, render());
  console.log(`已安装 Kimi 子代理 bilibili-video：${target}`);
  console.log('新会话中使用：kimi --agent bilibili-video');
  console.log('或在主会话中说：使用 bilibili-video 子代理看这个视频……');
}
