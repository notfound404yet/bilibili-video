/**
 * bilibili-source.js — 可配置 yt-dlp CLI 适配器。禁止 shell 拼接；测试注入 runner。
 * URL 仅允许 bilibili.com HTTPS（拒绝 b23.tv 短链）；并校验结果 webpage_url。
 *
 * Cookie 优先级：显式 cookiesFile > 浏览器 Cookie（Windows 默认 Edge 优先）> 二维码 Cookie 文件。
 * 浏览器 Cookie 通过 yt-dlp `--cookies-from-browser` 读取，不是网页自动登录。
 * Cookie 内容与文件路径不会写入日志、仓库、错误信息或公开 descriptor。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizePartId, videoKeyOf, contentHash, extractBilibiliId } from '../ids.js';
import { normalizeSourceResult } from './source-adapter.js';
import { assertSafeBilibiliUrl, assertSafeBilibiliResultUrl } from '../url-allowlist.js';
import { spawnBounded } from '../bounded-stdio.js';

/** 优先原生 1080p；没有 >=1080p 时取实际可得的最高清晰度。 */
export const BILIBILI_VIDEO_SELECTOR = 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b';

export const LOGIN_QR_HINT = '运行 python scripts/bilibili_access.py login --wait（或 qr --wait）扫码登录后重试';

const BROWSER_OFF_VALUES = new Set(['off', 'none', 'false', '0', 'disabled', 'no']);

export function resolveYtDlpPath({ explicit = null, env = process.env } = {}) {
  return explicit || env.DSH_YTDLP_PATH || 'yt-dlp';
}

export function defaultBrowserOrder(platform = process.platform) {
  if (platform === 'win32') return ['edge', 'chrome', 'firefox'];
  if (platform === 'darwin') return ['safari', 'chrome', 'firefox', 'edge'];
  return ['chrome', 'chromium', 'firefox', 'edge'];
}

function parseBrowserSpec(value) {
  if (value === false) return [];
  if (value === true || value == null) return null;
  if (Array.isArray(value)) {
    const items = value
      .flatMap((item) => String(item ?? '').split(','))
      .map((item) => item.trim())
      .filter(Boolean);
    if (!items.length) return [];
    if (items.every((item) => BROWSER_OFF_VALUES.has(item.toLowerCase()))) return [];
    return items.filter((item) => !BROWSER_OFF_VALUES.has(item.toLowerCase()));
  }
  const text = String(value).trim();
  if (!text) return [];
  const parts = text.split(',').map((item) => item.trim()).filter(Boolean);
  if (!parts.length) return [];
  if (parts.every((item) => BROWSER_OFF_VALUES.has(item.toLowerCase()))) return [];
  return parts.filter((item) => !BROWSER_OFF_VALUES.has(item.toLowerCase()));
}

/**
 * 解析浏览器尝试顺序。显式选项优先，其次环境变量，最后按平台默认。
 * 环境变量：DSH_BILIBILI_BROWSER（或 KIMI_BILIBILI_BROWSER / BILIBILI_BROWSER），
 * 设为 off/none/0/false/disabled 可关闭浏览器 Cookie。
 */
export function resolveBrowserList({
  cookiesFromBrowser = undefined,
  env = process.env,
  platform = process.platform,
} = {}) {
  let browsers = parseBrowserSpec(cookiesFromBrowser);
  if (browsers === null) {
    const envValue = env?.DSH_BILIBILI_BROWSER
      ?? env?.KIMI_BILIBILI_BROWSER
      ?? env?.BILIBILI_BROWSER;
    if (envValue !== undefined && envValue !== null && String(envValue).trim() !== '') {
      browsers = parseBrowserSpec(envValue);
    }
  }
  if (browsers === null) browsers = defaultBrowserOrder(platform);
  return browsers;
}

export function defaultQrCookiesFile({ env = process.env, kimiCodeHome = null } = {}) {
  const home = kimiCodeHome
    || env?.KIMI_CODE_HOME
    || env?.DSH_KIMI_CODE_HOME
    || join(homedir(), '.kimi-code');
  return join(home, 'credentials', 'bilibili-cookies.txt');
}

/**
 * 按优先级生成有序 Cookie 策略。每个策略只描述来源，不读取 Cookie 内容。
 */
export function buildCookieStrategies({
  cookiesFile = null,
  cookiesFromBrowser = undefined,
  env = process.env,
  platform = process.platform,
  qrCookiesFile = null,
  kimiCodeHome = null,
  exists = existsSync,
} = {}) {
  if (cookiesFile) {
    return [{
      kind: 'file',
      origin: 'explicit',
      label: 'explicit-file',
      args: ['--cookies', String(cookiesFile)],
    }];
  }
  const browsers = resolveBrowserList({ cookiesFromBrowser, env, platform });
  const qrPath = qrCookiesFile || defaultQrCookiesFile({ env, kimiCodeHome });
  const hasQrFile = Boolean(qrPath && exists(qrPath));
  const strategies = [];
  for (const browser of browsers) {
    strategies.push({
      kind: 'browser',
      browser,
      label: `browser:${browser}`,
      args: ['--cookies-from-browser', browser],
    });
  }
  if (hasQrFile) {
    strategies.push({
      kind: 'file',
      origin: 'qr',
      label: 'qr-file',
      args: ['--cookies', String(qrPath)],
    });
  }
  if (!strategies.length) {
    strategies.push({ kind: 'none', label: 'none', args: [] });
  }
  return strategies;
}

/** 清理错误文本中的 Cookie / 凭据；用于错误消息、attempts 和 stderr 摘要。 */
export function redactSensitiveText(input, maxLength = 300) {
  let text = String(input ?? '');
  text = text.replace(/(cookie\s*:\s*)[^\r\n]+/gi, '$1[redacted]');
  text = text.replace(
    /((?:SESSDATA|bili_jct|DedeUserID(?:_ckMd5)?|buvid3|buvid4|access_key|refresh_token|csrf)\s*[=:]\s*)[^;\s&'"]+/gi,
    '$1[redacted]',
  );
  text = text.replace(/(--cookies(?:-from-browser)?\s+)[^\s]+/gi, '$1[redacted]');
  text = text.replace(/https?:\/\/[^\s]*(?:SESSDATA|bili_jct|DedeUserID)[^\s]*/gi, '[redacted-url]');
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`;
  return text;
}

/** 选择实际视频流：优先原生 1080p；没有 >=1080p 时取最高；再退回不完整格式。 */
export function selectVideoFormat(formats = []) {
  const list = Array.isArray(formats) ? formats : [];
  const vids = list.filter((f) => f?.url && f.vcodec && f.vcodec !== 'none' && Number(f.height) > 0);
  if (!vids.length) return list.find((f) => f?.url && f.vcodec && f.vcodec !== 'none') || null;
  const sorted = [...vids].sort((a, b) => Number(a.height) - Number(b.height));
  const atLeast1080 = sorted.filter((f) => Number(f.height) >= 1080);
  if (atLeast1080.length) return atLeast1080[0];
  return sorted[sorted.length - 1];
}

export function availableVideoHeights(formats = []) {
  if (!Array.isArray(formats)) return [];
  return [...new Set(
    formats
      .map((f) => Number(f?.height))
      .filter((h) => Number.isFinite(h) && h > 0),
  )].sort((a, b) => b - a);
}

function qualitySummary(formats, selectedVideo) {
  const heights = availableVideoHeights(formats);
  const maxHeight = heights.length ? heights[0] : null;
  return {
    selector: BILIBILI_VIDEO_SELECTOR,
    requestedMaxHeight: 1080,
    width: selectedVideo?.width != null ? Number(selectedVideo.width) : null,
    height: selectedVideo?.height != null ? Number(selectedVideo.height) : null,
    formatId: selectedVideo?.format_id != null ? String(selectedVideo.format_id) : null,
    availableHeights: heights,
    maxAvailableHeight: maxHeight,
    below1080p: maxHeight != null && maxHeight < 1080,
  };
}

function buildCookieFailure(attempts, strategies) {
  const labels = attempts.map((a) => a.source).join(', ');
  const onlyExplicit = strategies.length === 1 && strategies[0].origin === 'explicit';
  const triedQr = strategies.some((s) => s.origin === 'qr');
  const noneOnly = strategies.length === 1 && strategies[0].kind === 'none';
  const lastDetail = attempts.length ? attempts[attempts.length - 1].detail : 'no attempt';
  const prefix = noneOnly
    ? 'yt-dlp failed (browser cookies disabled, no QR cookie file)'
    : `yt-dlp failed after cookie sources [${labels}]`;
  const err = new Error(`${prefix}: ${lastDetail}`);
  err.code = onlyExplicit ? 'YTDLP' : 'BILIBILI_LOGIN_REQUIRED';
  if (onlyExplicit) {
    err.hint = `显式 Cookie 文件不可用或已失效；${LOGIN_QR_HINT}`;
  } else if (triedQr) {
    err.hint = `浏览器 Cookie 与二维码 Cookie 文件均不可用；${LOGIN_QR_HINT}`;
  } else {
    err.hint = `浏览器 Cookie 不可用且未找到二维码 Cookie 文件；${LOGIN_QR_HINT}`;
  }
  err.attempts = attempts.map((a) => ({ source: a.source, ok: false, detail: a.detail }));
  return err;
}

/**
 * @param {{
 *   ytdlpPath?: string,
 *   runner?: (args: string[], opts) => Promise<{ stdout: string, stderr: string, code: number }>,
 *   clock?: () => string,
 *   cookiesFile?: string|null,
 *   cookiesFromBrowser?: string|string[]|false|null,
 *   env?: Record<string, string>,
 *   platform?: string,
 *   qrCookiesFile?: string|null,
 *   kimiCodeHome?: string|null,
 * }} opts
 */
export function createBilibiliSource(opts = {}) {
  const {
    ytdlpPath = null,
    runner = null,
    clock = () => new Date().toISOString(),
    cookiesFile = null,
    cookiesFromBrowser = undefined,
    env = process.env,
    platform = process.platform,
    qrCookiesFile = null,
    kimiCodeHome = null,
  } = opts;

  const bin = resolveYtDlpPath({ explicit: ytdlpPath, env });

  async function run(args, { signal, timeoutMs = 60_000 } = {}) {
    if (runner) return runner(args, { signal, timeoutMs });
    return spawnBounded(bin, args, { signal, timeoutMs });
  }

  function cookieStrategies() {
    return buildCookieStrategies({
      cookiesFile,
      cookiesFromBrowser,
      env,
      platform,
      qrCookiesFile,
      kimiCodeHome,
    });
  }

  async function runWithCookies(baseArgs, url, { signal, timeoutMs = 60_000 } = {}) {
    const strategies = cookieStrategies();
    const attempts = [];
    for (const strategy of strategies) {
      let result;
      try {
        result = await run([...baseArgs, ...strategy.args, url], { signal, timeoutMs });
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        attempts.push({ source: strategy.label, detail: redactSensitiveText(e?.message || e) });
        continue;
      }
      if (signal?.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      if (result?.code === 0) return { result, strategy };
      attempts.push({
        source: strategy.label,
        detail: redactSensitiveText(result?.stderr || result?.stdout || `exit ${result?.code}`),
      });
    }
    throw buildCookieFailure(attempts, strategies);
  }

  function cookieSourceLabel(strategy) {
    return strategy?.label || 'none';
  }

  return {
    name: 'bilibili-source',
    version: '1',
    async available() {
      try {
        const r = await run(['--version'], { timeoutMs: 10_000 });
        if (r.code !== 0) {
          return {
            ok: false,
            reason: 'unavailable',
            detail: `yt-dlp exited ${r.code}`,
            hint: 'Install yt-dlp or set DSH_YTDLP_PATH',
          };
        }
        return { ok: true, version: String(r.stdout || '').trim() };
      } catch (e) {
        return {
          ok: false,
          reason: 'unavailable',
          detail: e.message,
          hint: 'Install yt-dlp or set DSH_YTDLP_PATH; file source still works',
        };
      }
    },

    async resolve(source, { signal, downloadMedia = false, cachePath = null } = {}) {
      const avail = await this.available();
      if (!avail.ok) {
        const err = new Error(`bilibili source unavailable: ${avail.detail}`);
        err.code = 'UNAVAILABLE';
        err.hint = avail.hint;
        throw err;
      }

      const url = assertSafeBilibiliUrl(source.url || source.uri || '');
      const partId = normalizePartId(source.partId || 'p1');
      const baseArgs = [
        '--dump-single-json',
        '--skip-download',
        '--no-playlist',
      ];
      const { result: r, strategy } = await runWithCookies(baseArgs, url, { signal });
      if (signal?.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      if (r.code !== 0) {
        const err = new Error(`yt-dlp failed: ${redactSensitiveText(r.stderr || r.stdout || r.code)}`);
        err.code = 'YTDLP';
        throw err;
      }

      let meta;
      try {
        meta = JSON.parse(r.stdout);
      } catch (e) {
        const err = new Error(`invalid yt-dlp json: ${e.message}`);
        err.code = 'INVALID_JSON';
        throw err;
      }

      const formats = Array.isArray(meta.formats) ? meta.formats : [];
      const selectedVideo = selectVideoFormat(formats);
      const quality = qualitySummary(formats, selectedVideo);

      // 结果 URL 必须仍在白名单（防重定向到内网/任意站）
      const webpage = assertSafeBilibiliResultUrl(meta.webpage_url || url);
      const bvid = extractBilibiliId(meta.id || meta.display_id || webpage || url);
      const videoKey = videoKeyOf({ kind: 'bilibili', url: webpage, bvid, partId });
      const subtitles = normalizeYtSubtitles(meta.subtitles || meta.automatic_captions || {});
      const fingerprint = contentHash(JSON.stringify({
        id: meta.id,
        duration: meta.duration,
        title: meta.title,
        partId,
      }));

      let mediaRef = {
        kind: 'bilibili',
        url: webpage,
        cached: false,
        path: null,
        downloadRequested: false,
        quality,
      };

      if (downloadMedia && cachePath) {
        mkdirSync(dirname(cachePath), { recursive: true });
        const dlArgs = [
          '--no-playlist',
          '-f', BILIBILI_VIDEO_SELECTOR,
          '-o', cachePath,
          '--merge-output-format', 'mp4',
          ...strategy.args,
        ];
        const dl = await run([...dlArgs, webpage], { signal, timeoutMs: 600_000 });
        if (signal?.aborted) {
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        }
        if (dl.code !== 0) {
          const err = new Error(`yt-dlp download failed: ${redactSensitiveText(dl.stderr || dl.code)}`);
          err.code = 'YTDLP_DOWNLOAD';
          throw err;
        }
        mediaRef = {
          kind: 'bilibili',
          url: webpage,
          cached: true,
          path: cachePath,
          downloadRequested: true,
          quality,
        };
      } else if (downloadMedia) {
        mediaRef.downloadRequested = true;
      }

      return normalizeSourceResult({
        videoKey,
        metadata: {
          title: meta.title || null,
          uploader: meta.uploader || meta.channel || null,
          durationMs: meta.duration != null ? Math.round(meta.duration * 1000) : null,
          bvid,
          webpage_url: webpage,
          description: typeof meta.description === 'string'
            ? meta.description.slice(0, 2000)
            : null,
        },
        parts: [{ partId, title: meta.title || partId }],
        subtitles,
        subtitleMap: meta.subtitles || meta.automatic_captions || {},
        mediaRef,
        fingerprint,
        provenance: {
          adapter: 'bilibili-source',
          version: '1',
          generatedAt: clock(),
          ytdlp: avail.version || null,
          cookieSource: cookieSourceLabel(strategy),
          quality,
        },
      });
    },

    /**
     * 解析流地址到内存 descriptor（不落盘、不含 cookie）。
     * 公开工具不得直接传 CDN URL；仅通过本方法创建 descriptor。
     */
    async resolveStreams(source, { signal } = {}) {
      const avail = await this.available();
      if (!avail.ok) {
        const err = new Error(`bilibili source unavailable: ${avail.detail}`);
        err.code = 'UNAVAILABLE';
        err.hint = avail.hint;
        throw err;
      }

      const url = assertSafeBilibiliUrl(source.url || source.uri || '');
      const partId = normalizePartId(source.partId || 'p1');
      const baseArgs = [
        '--dump-single-json',
        '--skip-download',
        '--no-playlist',
      ];
      const { result: r, strategy } = await runWithCookies(baseArgs, url, { signal });
      if (signal?.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      if (r.code !== 0) {
        const err = new Error(`yt-dlp failed: ${redactSensitiveText(r.stderr || r.stdout || r.code)}`);
        err.code = 'YTDLP';
        throw err;
      }

      let meta;
      try {
        meta = JSON.parse(r.stdout);
      } catch (e) {
        const err = new Error(`invalid yt-dlp json: ${e.message}`);
        err.code = 'INVALID_JSON';
        throw err;
      }

      const webpage = assertSafeBilibiliResultUrl(meta.webpage_url || url);
      const bvid = extractBilibiliId(meta.id || meta.display_id || webpage || url);
      const cid = meta.cid != null ? String(meta.cid) : null;
      const durationMs = meta.duration != null ? Math.round(meta.duration * 1000) : null;
      const formats = Array.isArray(meta.formats) ? meta.formats : [];
      const audioFmt = pickAudioFormat(formats);
      const videoFmt = selectVideoFormat(formats);
      const quality = qualitySummary(formats, videoFmt);
      if (!audioFmt?.url && !videoFmt?.url) {
        const err = new Error('no usable audio/video format in yt-dlp json');
        err.code = 'NO_STREAM';
        throw err;
      }

      const now = Date.now();
      const httpHeaders = sanitizeStreamHeaders(meta.http_headers || {});
      const contentFingerprint = contentHash(JSON.stringify({
        id: meta.id,
        cid,
        partId,
        duration: meta.duration,
        audio: audioFmt?.format_id,
        video: videoFmt?.format_id,
      }));

      // 内存短生命周期；调用方不得写入 manifest/state/cache/log
      return {
        webpageUrl: webpage,
        bvid,
        cid,
        partId,
        durationMs,
        resolvedAt: now,
        expiresAt: now + 30 * 60_000,
        cookieSource: cookieSourceLabel(strategy),
        quality,
        audio: audioFmt ? {
          url: audioFmt.url,
          formatId: String(audioFmt.format_id || ''),
          ext: String(audioFmt.ext || 'm4a'),
          headers: { ...httpHeaders, ...sanitizeStreamHeaders(audioFmt.http_headers) },
        } : null,
        video: videoFmt ? {
          url: videoFmt.url,
          formatId: String(videoFmt.format_id || ''),
          width: Number(videoFmt.width) || null,
          height: Number(videoFmt.height) || null,
          headers: { ...httpHeaders, ...sanitizeStreamHeaders(videoFmt.http_headers) },
        } : null,
        subtitles: normalizeYtSubtitles(meta.subtitles || meta.automatic_captions || {}),
        subtitleMap: meta.subtitles || meta.automatic_captions || {},
        contentFingerprint,
      };
    },
  };
}

function sanitizeStreamHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = String(k);
    const val = String(v);
    if (/[\u0000-\u001f\u007f]/.test(key + val) || /[\r\n]/.test(key + val)) continue;
    // 不保留 cookie/authorization
    if (/^(cookie|authorization|set-cookie)$/i.test(key)) continue;
    out[key] = val;
  }
  return out;
}

function pickAudioFormat(formats) {
  const audioOnly = formats.filter((f) => f?.url && (f.vcodec === 'none' || !f.vcodec)
    && f.acodec && f.acodec !== 'none');
  if (audioOnly.length) {
    return audioOnly.sort((a, b) => (Number(a.abr) || 0) - (Number(b.abr) || 0))[0];
  }
  return formats.find((f) => f?.url && f.acodec && f.acodec !== 'none') || null;
}

export function normalizeYtSubtitles(map) {
  const out = [];
  for (const [lang, list] of Object.entries(map || {})) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item?.data && Array.isArray(item.data)) {
        for (const line of item.data) {
          out.push({
            lang,
            startMs: Math.round((line.start ?? line.from ?? 0) * 1000),
            endMs: Math.round(
              line.to != null
                ? Number(line.to) * 1000
                : ((line.start ?? line.from ?? 0) + (line.dur || 0)) * 1000,
            ),
            text: String(line.text || line.content || '').trim(),
            sourceType: 'bilibili',
          });
        }
      }
      // URL-only 条目保留占位，供 subtitle-coordinator 物化；不把签名 URL 写入 text
      if (item?.url && !item?.data) {
        out.push({
          lang,
          startMs: 0,
          endMs: 0,
          text: '',
          sourceType: 'bilibili',
          _urlPending: true,
          // 仅内部使用；对外 sanitize 时剥掉
          _subtitleUrl: item.url,
        });
      }
    }
  }
  return out.filter((s) => s.text || s._urlPending);
}
