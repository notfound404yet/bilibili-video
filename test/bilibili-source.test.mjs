import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BILIBILI_VIDEO_SELECTOR,
  availableVideoHeights,
  buildCookieStrategies,
  createBilibiliSource,
  defaultBrowserOrder,
  defaultQrCookiesFile,
  redactSensitiveText,
  resolveBrowserList,
  resolveYtDlpPath,
  selectVideoFormat,
} from '../src/video-index/adapters/bilibili-source.js';

const missingQr = () => join(tmpdir(), `bili-test-missing-${randomUUID()}.txt`);

const AUDIO_FMT = {
  format_id: '30280',
  url: 'https://cdn.example/audio.m4a',
  vcodec: 'none',
  acodec: 'mp4a',
  abr: 128,
};

function videoFmt(height, id = `v${height}`) {
  return {
    format_id: id,
    url: `https://cdn.example/${id}.mp4`,
    vcodec: 'avc1',
    acodec: 'none',
    width: Math.round(height * 16 / 9),
    height,
  };
}

function metaWith(formats, extra = {}) {
  return {
    id: 'BV1xx411c7mD',
    title: 'demo',
    duration: 12.5,
    uploader: 'up',
    webpage_url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    formats,
    subtitles: {},
    ...extra,
  };
}

function makeRunner({ meta, fail = () => null, calls = [] }) {
  return async (args) => {
    calls.push(args);
    if (args.includes('--version')) return { code: 0, stdout: '2024.01.01\n', stderr: '' };
    const failed = fail(args);
    if (failed) return failed;
    if (args.includes('-o')) return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: JSON.stringify(meta), stderr: '' };
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-src-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    result = fn(dir);
  } catch (e) {
    cleanup();
    throw e;
  }
  if (result && typeof result.then === 'function') return result.finally(cleanup);
  cleanup();
  return result;
}

function contentCalls(_meta, calls) {
  return calls.filter((args) => !args.includes('--version'));
}

test('yt-dlp 路径优先级：显式 > 环境变量 > PATH 名', () => {
  assert.equal(resolveYtDlpPath({ explicit: 'C:/yt-dlp.exe', env: { DSH_YTDLP_PATH: 'x' } }), 'C:/yt-dlp.exe');
  assert.equal(resolveYtDlpPath({ env: { DSH_YTDLP_PATH: 'D:/yt-dlp' } }), 'D:/yt-dlp');
  assert.equal(resolveYtDlpPath({ env: {} }), 'yt-dlp');
});

test('fake CLI：参数为数组，无 shell；解析 JSON 元数据', async () => {
  const calls = [];
  const src = createBilibiliSource({
    env: {},
    platform: 'win32',
    qrCookiesFile: missingQr(),
    runner: async (args) => {
      calls.push(args);
      assert.ok(Array.isArray(args));
      assert.ok(!args.some((a) => String(a).includes('&&') || String(a).includes('|')));
      if (args.includes('--version')) {
        return { code: 0, stdout: '2024.01.01\n', stderr: '' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 'BV1xx411c7mD',
          title: 'demo',
          duration: 12.5,
          uploader: 'up',
          webpage_url: 'https://www.bilibili.com/video/BV1xx411c7mD',
          subtitles: {},
        }),
        stderr: '',
      };
    },
  });
  const avail = await src.available();
  assert.equal(avail.ok, true);
  const r = await src.resolve({
    kind: 'bilibili',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    partId: 'p1',
  });
  assert.match(r.videoKey, /bilibili:BV1xx411c7mD:p1/i);
  assert.equal(r.metadata.title, 'demo');
  assert.ok(r.fingerprint);
  assert.equal(r.provenance.adapter, 'bilibili-source');
  assert.ok(calls.every((c) => Array.isArray(c)));
});

test('缺少 yt-dlp 时 unavailable，不影响协议形状', async () => {
  const src = createBilibiliSource({
    env: {},
    qrCookiesFile: missingQr(),
    runner: async () => {
      const e = new Error('spawn ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
  });
  const avail = await src.available();
  assert.equal(avail.ok, false);
  assert.equal(avail.reason, 'unavailable');
});

test('非法 JSON / 非零退出', async () => {
  const badJson = createBilibiliSource({
    env: {},
    platform: 'win32',
    qrCookiesFile: missingQr(),
    runner: async (args) => {
      if (args.includes('--version')) return { code: 0, stdout: '1', stderr: '' };
      return { code: 0, stdout: 'not-json', stderr: '' };
    },
  });
  await assert.rejects(() => badJson.resolve({ url: 'https://www.bilibili.com/video/BVxxx' }));

  const nonzero = createBilibiliSource({
    env: {},
    platform: 'win32',
    qrCookiesFile: missingQr(),
    runner: async (args) => {
      if (args.includes('--version')) return { code: 0, stdout: '1', stderr: '' };
      return { code: 2, stdout: '', stderr: 'login required' };
    },
  });
  const err = await nonzero.resolve({ url: 'https://www.bilibili.com/video/BVxxx' }).catch((e) => e);
  assert.equal(err.code, 'BILIBILI_LOGIN_REQUIRED');
  assert.match(err.hint, /qr --wait/);
});

test('默认浏览器顺序：Windows 优先 Edge，环境变量与选项可覆盖/关闭', () => {
  assert.deepEqual(defaultBrowserOrder('win32'), ['edge', 'chrome', 'firefox']);
  assert.equal(defaultBrowserOrder('darwin')[0], 'safari');
  assert.equal(defaultBrowserOrder('linux')[0], 'chrome');

  assert.equal(resolveBrowserList({ env: {}, platform: 'win32' })[0], 'edge');
  assert.deepEqual(resolveBrowserList({ env: {}, platform: 'linux' }), ['chrome', 'chromium', 'firefox', 'edge']);
  assert.deepEqual(resolveBrowserList({ env: { DSH_BILIBILI_BROWSER: 'off' } }), []);
  assert.deepEqual(resolveBrowserList({ env: { DSH_BILIBILI_BROWSER: 'firefox,chrome' } }), ['firefox', 'chrome']);
  assert.deepEqual(resolveBrowserList({ cookiesFromBrowser: false, env: {} }), []);
  assert.deepEqual(resolveBrowserList({ cookiesFromBrowser: 'chrome', env: { DSH_BILIBILI_BROWSER: 'off' } }), ['chrome']);
  assert.deepEqual(resolveBrowserList({ cookiesFromBrowser: ['edge'], env: {} }), ['edge']);

  const qrHome = join('/tmp', 'kimi-home');
  assert.equal(
    defaultQrCookiesFile({ env: {}, kimiCodeHome: qrHome }),
    join(qrHome, 'credentials', 'bilibili-cookies.txt'),
  );
  assert.equal(
    defaultQrCookiesFile({ env: { KIMI_CODE_HOME: qrHome } }),
    join(qrHome, 'credentials', 'bilibili-cookies.txt'),
  );
});

test('Cookie 策略：显式文件优先，关闭浏览器无二维码时匿名，有二维码时回退', () => {
  const explicit = buildCookieStrategies({
    cookiesFile: '/tmp/explicit-cookies.txt',
    env: {},
    qrCookiesFile: '/tmp/qr-cookies.txt',
    exists: () => {
      throw new Error('显式 cookiesFile 不应检查其他来源');
    },
  });
  assert.equal(explicit.length, 1);
  assert.equal(explicit[0].label, 'explicit-file');
  assert.deepEqual(explicit[0].args, ['--cookies', '/tmp/explicit-cookies.txt']);

  const disabled = buildCookieStrategies({
    cookiesFromBrowser: false,
    env: {},
    platform: 'win32',
    qrCookiesFile: missingQr(),
  });
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].kind, 'none');
  assert.deepEqual(disabled[0].args, []);

  const envOff = buildCookieStrategies({
    env: { DSH_BILIBILI_BROWSER: 'off' },
    platform: 'win32',
    qrCookiesFile: '/tmp/qr-cookies.txt',
    exists: (p) => p === '/tmp/qr-cookies.txt',
  });
  assert.deepEqual(envOff.map((s) => s.label), ['qr-file']);
  assert.deepEqual(envOff[0].args, ['--cookies', '/tmp/qr-cookies.txt']);

  const browserFirst = buildCookieStrategies({
    env: {},
    platform: 'win32',
    qrCookiesFile: '/tmp/qr-cookies.txt',
    exists: (p) => p === '/tmp/qr-cookies.txt',
  });
  assert.deepEqual(browserFirst.map((s) => s.label), ['browser:edge', 'browser:chrome', 'browser:firefox', 'qr-file']);
});

test('resolve 默认使用本机浏览器 Cookie（Windows Edge）并记录质量', async () => {
  const calls = [];
  const meta = metaWith([AUDIO_FMT, videoFmt(720), videoFmt(1080, '30080')]);
  const runner = makeRunner({ meta, calls });
  const src = createBilibiliSource({
    env: {},
    platform: 'win32',
    qrCookiesFile: missingQr(),
    runner,
  });

  await withTempDir(async (dir) => {
    const r = await src.resolve(
      { kind: 'bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD', partId: 'p1' },
      { downloadMedia: true, cachePath: join(dir, 'source.mp4') },
    );
    const content = contentCalls(meta, calls);
    const dump = content.find((args) => args.includes('--dump-single-json'));
    const download = content.find((args) => args.includes('-o'));
    assert.ok(dump.includes('--cookies-from-browser'));
    assert.equal(dump[dump.indexOf('--cookies-from-browser') + 1], 'edge');
    assert.ok(!dump.includes('--cookies'));
    assert.equal(r.provenance.cookieSource, 'browser:edge');
    assert.equal(r.mediaRef.quality.height, 1080);
    assert.equal(r.mediaRef.quality.formatId, '30080');
    assert.equal(r.mediaRef.quality.below1080p, false);
    assert.equal(r.mediaRef.quality.maxAvailableHeight, 1080);
    assert.deepEqual(r.mediaRef.quality.availableHeights, [1080, 720]);

    assert.ok(download.includes('-f'));
    assert.equal(download[download.indexOf('-f') + 1], BILIBILI_VIDEO_SELECTOR);
    assert.match(BILIBILI_VIDEO_SELECTOR, /height<=1080/);
    assert.ok(!BILIBILI_VIDEO_SELECTOR.includes('<=720'));
    assert.equal(download[download.indexOf('--cookies-from-browser') + 1], 'edge');
    assert.equal(content.filter((args) => args.includes('--dump-single-json')).length, 1);
  });
});

test('显式 cookiesFile 优先于浏览器，所有路径一致', async () => {
  const calls = [];
  const meta = metaWith(
    [AUDIO_FMT, videoFmt(1080, '30080')],
    { http_headers: { Referer: 'https://www.bilibili.com/', Cookie: 'SESSDATA=TOP_SECRET' } },
  );
  const runner = makeRunner({ meta, calls });
  const src = createBilibiliSource({
    env: {},
    platform: 'win32',
    cookiesFile: '/tmp/explicit-cookies.txt',
    qrCookiesFile: missingQr(),
    runner,
  });

  await withTempDir(async (dir) => {
    const r = await src.resolve(
      { kind: 'bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD', partId: 'p1' },
      { downloadMedia: true, cachePath: join(dir, 'source.mp4') },
    );
    assert.equal(r.provenance.cookieSource, 'explicit-file');
    const streams = await src.resolveStreams({
      kind: 'bilibili',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      partId: 'p1',
    });
    assert.equal(streams.cookieSource, 'explicit-file');
    assert.equal(streams.video.height, 1080);
    assert.equal(streams.quality.height, 1080);
    assert.equal(streams.video.headers.Cookie, undefined);
    assert.equal(JSON.stringify(streams).includes('TOP_SECRET'), false);

    const content = calls.filter((args) => !args.includes('--version'));
    assert.ok(content.length >= 3);
    for (const args of content) {
      assert.ok(args.includes('--cookies'));
      assert.equal(args[args.indexOf('--cookies') + 1], '/tmp/explicit-cookies.txt');
      assert.ok(!args.includes('--cookies-from-browser'));
    }
  });

  const failingCalls = [];
  const failing = createBilibiliSource({
    env: {},
    platform: 'win32',
    cookiesFile: '/tmp/explicit-cookies.txt',
    qrCookiesFile: missingQr(),
    runner: makeRunner({
      meta,
      calls: failingCalls,
      fail: () => ({ code: 1, stdout: '', stderr: 'Cookie: SESSDATA=TOP_SECRET failed' }),
    }),
  });
  const err = await failing.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' }).catch((e) => e);
  assert.equal(err.code, 'YTDLP');
  assert.match(err.hint, /qr --wait/);
  assert.equal(String(err.message).includes('TOP_SECRET'), false);
  assert.equal(String(err.hint).includes('TOP_SECRET'), false);
  assert.equal(JSON.stringify(err.attempts).includes('TOP_SECRET'), false);
  assert.equal(failingCalls.filter((args) => !args.includes('--version')).length, 1);
});

test('关闭浏览器 Cookie 且无二维码文件时不传 Cookie 参数', async () => {
  for (const options of [
    { cookiesFromBrowser: false, env: {}, platform: 'win32' },
    { env: { DSH_BILIBILI_BROWSER: 'off' }, platform: 'win32' },
  ]) {
    const calls = [];
    const meta = metaWith([AUDIO_FMT, videoFmt(1080, '30080')]);
    const src = createBilibiliSource({
      ...options,
      qrCookiesFile: missingQr(),
      runner: makeRunner({ meta, calls }),
    });
    const r = await src.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
    assert.equal(r.provenance.cookieSource, 'none');
    const dump = contentCalls(meta, calls)[0];
    assert.ok(!dump.includes('--cookies-from-browser'));
    assert.ok(!dump.includes('--cookies'));
  }

  const failing = createBilibiliSource({
    cookiesFromBrowser: false,
    env: {},
    platform: 'win32',
    qrCookiesFile: missingQr(),
    runner: makeRunner({
      meta: metaWith([]),
      fail: () => ({ code: 1, stdout: '', stderr: 'login required' }),
    }),
  });
  await assert.rejects(
    () => failing.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' }),
    (err) => err.code === 'BILIBILI_LOGIN_REQUIRED' && /qr --wait/.test(err.hint),
  );
});

test('浏览器失败回退到二维码 Cookie 文件，resolve 与 resolveStreams 行为一致', async () => {
  await withTempDir(async (dir) => {
    const qrFile = join(dir, 'bilibili-cookies.txt');
    writeFileSync(qrFile, '# Netscape HTTP Cookie File\n', 'utf8');
    const calls = [];
    const meta = metaWith([AUDIO_FMT, videoFmt(720), videoFmt(1080, '30080')]);
    const runner = makeRunner({
      meta,
      calls,
      fail: (args) => {
        if (args.includes('--cookies-from-browser')) {
          return { code: 1, stdout: '', stderr: 'failed to open browser Cookie: SESSDATA=TOP_SECRET' };
        }
        if (args.includes('--cookies') && args[args.indexOf('--cookies') + 1] !== qrFile) {
          return { code: 1, stdout: '', stderr: 'wrong cookie file' };
        }
        return null;
      },
    });
    const src = createBilibiliSource({
      env: {},
      platform: 'win32',
      qrCookiesFile: qrFile,
      runner,
    });
    const r = await src.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
    assert.equal(r.provenance.cookieSource, 'qr-file');
    assert.equal(r.mediaRef.quality.height, 1080);
    assert.equal(JSON.stringify(r).includes('TOP_SECRET'), false);
    assert.equal(JSON.stringify(r).includes(qrFile), false);
    const dumpCalls = contentCalls(meta, calls);
    assert.deepEqual(
      dumpCalls.map((args) => (args.includes('--cookies-from-browser')
        ? `browser:${args[args.indexOf('--cookies-from-browser') + 1]}`
        : `file:${args[args.indexOf('--cookies') + 1]}`)),
      ['browser:edge', 'browser:chrome', 'browser:firefox', `file:${qrFile}`],
    );

    calls.length = 0;
    const streams = await src.resolveStreams({
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      partId: 'p1',
    });
    assert.equal(streams.cookieSource, 'qr-file');
    assert.equal(streams.video.height, 1080);
    assert.equal(streams.quality.height, 1080);
    assert.equal(JSON.stringify(streams).includes('TOP_SECRET'), false);
    assert.equal(JSON.stringify(streams).includes(qrFile), false);
    assert.equal(contentCalls(meta, calls).length, 4);
  });
});

test('浏览器与二维码文件都失败时抛出登录提示，重试次数有界且不泄露 Cookie', async () => {
  await withTempDir(async (dir) => {
    const qrFile = join(dir, 'bilibili-cookies.txt');
    writeFileSync(qrFile, '# Netscape HTTP Cookie File\n', 'utf8');
    const calls = [];
    const meta = metaWith([AUDIO_FMT, videoFmt(1080, '30080')]);
    const src = createBilibiliSource({
      env: {},
      platform: 'win32',
      qrCookiesFile: qrFile,
      runner: makeRunner({
        meta,
        calls,
        fail: () => ({ code: 1, stdout: '', stderr: 'Cookie: SESSDATA=TOP_SECRET --cookies C:/secret.txt' }),
      }),
    });
    const err = await src.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' }).catch((e) => e);
    assert.equal(err.code, 'BILIBILI_LOGIN_REQUIRED');
    assert.match(err.hint, /qr --wait/);
    assert.match(err.hint, /login --wait/);
    assert.match(err.hint, /二维码/);
    assert.equal(String(err.message).includes('TOP_SECRET'), false);
    assert.equal(JSON.stringify(err.attempts).includes('TOP_SECRET'), false);
    assert.equal(JSON.stringify(err.attempts).includes('secret.txt'), false);
    assert.equal(contentCalls(meta, calls).length, 4);
    assert.deepEqual(err.attempts.map((a) => a.source), [
      'browser:edge', 'browser:chrome', 'browser:firefox', 'qr-file',
    ]);

    calls.length = 0;
    const streamErr = await src.resolveStreams({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' }).catch((e) => e);
    assert.equal(streamErr.code, 'BILIBILI_LOGIN_REQUIRED');
    assert.match(streamErr.hint, /qr --wait/);
    assert.equal(contentCalls(meta, calls).length, 4);
  });
});

test('1080p 选择器：优先原生 1080，不静默用低清冒充，低清如实报告', async () => {
  assert.equal(selectVideoFormat([]), null);
  assert.equal(selectVideoFormat([videoFmt(720), videoFmt(1080, '1080'), videoFmt(1440, '1440')]).height, 1080);
  assert.equal(selectVideoFormat([videoFmt(360), videoFmt(1080, '1080')]).height, 1080);
  assert.equal(selectVideoFormat([videoFmt(360), videoFmt(720)]).height, 720);
  assert.deepEqual(availableVideoHeights([videoFmt(720), videoFmt(1080), videoFmt(720)]), [1080, 720]);

  const highMeta = metaWith([AUDIO_FMT, videoFmt(360), videoFmt(720), videoFmt(1080, '30080'), videoFmt(1440, '30081')]);
  const highSrc = createBilibiliSource({
    env: {},
    platform: 'win32',
    cookiesFromBrowser: false,
    qrCookiesFile: missingQr(),
    runner: makeRunner({ meta: highMeta }),
  });
  const resolved = await highSrc.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
  assert.equal(resolved.mediaRef.quality.height, 1080);
  assert.equal(resolved.mediaRef.quality.formatId, '30080');
  assert.deepEqual(resolved.mediaRef.quality.availableHeights, [1440, 1080, 720, 360]);
  assert.equal(resolved.mediaRef.quality.maxAvailableHeight, 1440);
  assert.equal(resolved.mediaRef.quality.below1080p, false);
  const highStreams = await highSrc.resolveStreams({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
  assert.equal(highStreams.video.height, 1080);
  assert.equal(highStreams.quality.height, 1080);

  const lowMeta = metaWith([AUDIO_FMT, videoFmt(360), videoFmt(480), videoFmt(720)]);
  const lowSrc = createBilibiliSource({
    env: {},
    platform: 'win32',
    cookiesFromBrowser: false,
    qrCookiesFile: missingQr(),
    runner: makeRunner({ meta: lowMeta }),
  });
  const low = await lowSrc.resolve({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
  assert.equal(low.mediaRef.quality.height, 720);
  assert.equal(low.mediaRef.quality.maxAvailableHeight, 720);
  assert.equal(low.mediaRef.quality.below1080p, true);
  assert.equal(low.mediaRef.quality.selector, BILIBILI_VIDEO_SELECTOR);
  const lowStreams = await lowSrc.resolveStreams({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' });
  assert.equal(lowStreams.video.height, 720);
  assert.equal(lowStreams.quality.below1080p, true);
  assert.equal(lowStreams.quality.maxAvailableHeight, 720);
});

test('敏感信息脱敏：Cookie 头、键值、参数与 URL', () => {
  const redacted = redactSensitiveText(
    'Cookie: SESSDATA=TOP_SECRET; bili_jct=ABC\n--cookies C:/private/c.txt '
    + 'https://x/?SESSDATA=OTHER&access_key=KEY bili_jct=XYZ',
  );
  for (const secret of ['TOP_SECRET', 'ABC', 'c.txt', 'OTHER', 'KEY', 'XYZ']) {
    assert.equal(redacted.includes(secret), false, `should redact ${secret}`);
  }
});
