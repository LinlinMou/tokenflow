import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaAccumulator, inferMediaKind } from '../src/media.js';

function scan(value, pathname, model) {
  const acc = createMediaAccumulator({ pathname, model });
  acc.observe(value);
  return acc.snapshot();
}

test('infers media kinds from paths and model names', () => {
  assert.equal(inferMediaKind('/v1/images/generations'), 'image');
  assert.equal(inferMediaKind('/v1/audio/transcriptions'), 'audio');
  assert.equal(inferMediaKind('/v1/videos/generations'), 'video');
  assert.equal(inferMediaKind('/v1/chat/completions', 'gpt-image-1'), 'image');
  assert.equal(inferMediaKind('/v1/chat/completions', 'gpt-4o-audio-preview'), 'audio');
  assert.equal(inferMediaKind('/v1/chat/completions', 'veo-3'), 'video');
  assert.equal(inferMediaKind('/v1/embeddings', 'text-embedding-3-small'), null);
});

test('counts OpenAI image outputs and avoids double counting', () => {
  const media = scan({
    created: 1,
    data: [
      { url: 'https://example.test/1.png', revised_prompt: 'x' },
      { b64_json: 'AAAA' },
    ],
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
  }, '/v1/images/generations', 'gpt-image-1');
  assert.equal(media.images, 2);
  assert.equal(media.audioMs, 0);
});

test('counts Gemini inline image parts', () => {
  const media = scan({
    candidates: [{
      content: {
        parts: [
          { text: 'here' },
          { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
        ],
      },
    }],
  }, '/v1beta/models/gemini-2.5-flash-image:generateContent', 'gemini-2.5-flash-image');
  assert.equal(media.images, 1);
});

test('counts Responses image generation output', () => {
  const media = scan({
    output: [
      { type: 'message', content: [] },
      { type: 'image_generation_call', result: 'AAAA' },
    ],
  }, '/v1/responses', 'gpt-4.1');
  assert.equal(media.images, 1);
});

test('does not count url citations or file links as generated images', () => {
  const media = scan({
    output: [{
      type: 'message',
      content: [{ type: 'url_citation', url: 'https://example.test/article' }],
    }],
    sources: [{ url: 'https://example.test/source' }],
  }, '/v1/responses', 'gpt-5.1');
  assert.equal(media.images, 0);
});

test('reads audio duration from both usage and top-level duration with max', () => {
  const media = scan({
    text: 'hello',
    duration: 12.4,
    usage: { type: 'duration', seconds: 12.4 },
  }, '/v1/audio/transcriptions', 'gpt-4o-transcribe');
  assert.equal(media.audioMs, 12_400);
});

test('reads string-form durations and seconds', () => {
  const media = scan({
    text: 'hello',
    duration: '10.5',
    usage: { type: 'duration', seconds: '12' },
  }, '/v1/audio/transcriptions', 'gpt-4o-transcribe');
  assert.equal(media.audioMs, 12_000);
});

test('counts string URL image outputs', () => {
  const media = scan({
    data: ['https://example.test/a.png', 'https://example.test/b.png'],
  }, '/v1/images/generations', 'gpt-image-1');
  assert.equal(media.images, 2);
});

test('records speech character usage when returned', () => {
  const media = scan({
    usage: { characters: 321 },
  }, '/v1/audio/speech', 'gpt-4o-mini-tts');
  assert.equal(media.characters, 321);
});

test('reads video duration from generated video objects', () => {
  const media = scan({
    generatedVideos: [
      { video_url: 'https://example.test/a.mp4', duration: 5 },
      { video_url: 'https://example.test/b.mp4', duration: 8 },
    ],
  }, '/v1/videos/generations', 'veo-3');
  assert.equal(media.videoMs, 13_000);
});

test('reads nested audio duration from multimodal output objects', () => {
  const media = scan({
    output: [{
      type: 'audio',
      audio: { duration: 7.25, data: 'AAAA' },
    }],
  }, '/v1/responses', 'gpt-4o-audio-preview');
  assert.equal(media.audioMs, 7250);
});

test('reads a top-level video duration for video operations', () => {
  const media = scan({ status: 'complete', duration: 6 }, '/v1/videos/generations', 'sora-2');
  assert.equal(media.videoMs, 6000);
});

test('returns zero media for embeddings and rerank payloads', () => {
  const embedding = scan({ data: [{ embedding: [0.1] }], usage: { prompt_tokens: 5 } }, '/v1/embeddings', 'text-embedding-3-small');
  assert.deepEqual(embedding, { images: 0, audioMs: 0, videoMs: 0, characters: 0 });
  const rerank = scan({ results: [{ index: 0, relevance_score: 0.9 }], usage: { total_tokens: 8 } }, '/v1/rerank', 'rerank-v3');
  assert.deepEqual(rerank, { images: 0, audioMs: 0, videoMs: 0, characters: 0 });
});
