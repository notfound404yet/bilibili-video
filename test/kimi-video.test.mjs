import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVideoIndexEngine } from '../src/video-index/video-index-engine.js';
import { withLocalImages } from '../kimi/video-index.mjs';

test('Kimi CLI 返回索引内真实图片并拒绝目录外路径', () => {
  const root = mkdtempSync(join(tmpdir(), 'kimi-video-images-'));
  const inside = join(root, 'frame.png');
  const outside = join(tmpdir(), 'outside-frame.png');
  writeFileSync(inside, 'png');
  writeFileSync(outside, 'png');
  const result = withLocalImages({
    meta: {
      visualEvidence: [{ imageRef: inside }, { imageRef: outside }],
    },
  }, root);
  assert.deepEqual(result.images, [inside]);
});

test('B 站 cacheMedia 使用本地分块媒体并支持 zoom 新帧', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kimi-bilibili-cache-'));
  let streamCalls = 0;
  let downloadCalls = 0;
  const source = { kind: 'bilibili', url: 'https://www.bilibili.com/video/BV1e1xt6iEm7/', partId: 'p1' };
  const bilibiliSource = {
    async resolveStreams() {
      streamCalls += 1;
      return {
        webpageUrl: source.url,
        bvid: 'BV1e1xt6iEm7',
        partId: 'p1',
        durationMs: 1000,
        audio: { url: 'https://example.com/audio' },
        video: { url: 'https://example.com/video' },
        subtitles: [{ startMs: 0, endMs: 900, text: '本地缓存测试', sourceType: 'bilibili' }],
        subtitleMap: {},
        contentFingerprint: 'test',
      };
    },
    async resolve(_source, { downloadMedia, cachePath }) {
      assert.equal(downloadMedia, true);
      downloadCalls += 1;
      mkdirSync(join(cachePath, '..'), { recursive: true });
      writeFileSync(cachePath, 'media');
      return {
        mediaRef: { path: cachePath },
        subtitles: [{ startMs: 0, endMs: 900, text: '本地缓存测试', sourceType: 'bilibili' }],
        subtitleMap: {},
      };
    },
  };
  const engine = createVideoIndexEngine({
    rootDir: root,
    adapters: {
      bilibiliSource,
      extractAudio: async () => ({ path: 'unused.wav' }),
      extractFrames: async () => [{
        t: 0.5,
        timestampMs: 500,
        buf: Buffer.alloc(800 * 450 * 3, 40),
      }],
    },
  });
  try {
    const args = {
      source,
      execution: 'sync',
      capabilities: { storyboard: 'off' },
      analysisPolicy: { asr: { mode: 'off' } },
      indexOptions: { cacheMedia: true },
    };
    const indexed = await engine.indexAdaptive(args);
    const chunkManifest = readFileSync(join(
      root, 'bilibili=BV1e1xt6iEm7=p1', 'chunks', '000000', 'chunk-manifest.json',
    ), 'utf8');
    assert.equal(indexed.state, 'ready', chunkManifest);
    assert.equal(streamCalls, 1);
    assert.equal(downloadCalls, 1);
    const sourceRef = JSON.parse(readFileSync(join(
      root, 'bilibili=BV1e1xt6iEm7=p1', 'chunks', 'source-ref.json',
    ), 'utf8'));
    assert.equal(sourceRef.sourceMode, 'file');
    assert.ok(sourceRef.mediaPath.endsWith('source.mp4'));

    const zoomed = await engine.zoom({
      videoKey: indexed.videoKey,
      startMs: 400,
      endMs: 600,
    });
    assert.equal(zoomed.ok, true);
    assert.equal(zoomed.reused, false);
    assert.equal(zoomed.units[0].timestampMs, 500);

    await engine.indexAdaptive(args);
    assert.equal(streamCalls, 2);
    assert.equal(downloadCalls, 1);
  } finally {
    await engine.close();
  }
});
