/**
 * Media usage is intentionally separate from token normalization.  Providers do
 * not share a media-usage schema: an audio transcription may report seconds, an
 * image endpoint may only return output objects, and a video job may report a
 * duration.  This module extracts only objective, returned values and never
 * looks at prompt content.
 */

const IMAGE_MODEL = /(gpt-image|dall-?e|imagen|gemini[^ ]*image|flux|stable-diffusion|sdxl|seedream|qwen-image|kolors|recraft|ideogram)/i;
const AUDIO_MODEL = /(whisper|tts|transcribe|translation|speech|voice|audio|suno|musicgen)/i;
const VIDEO_MODEL = /(veo|sora|video|kling|runway|pika|luma|hailuo|minimax-video)/i;

export function inferMediaKind(pathname = '', model = '') {
  const path = String(pathname).toLowerCase();
  const name = String(model || '').toLowerCase();
  if (/(\/|^)(videos?|veo|sora)\b|generatevideo|text2video|image2video/.test(path) || VIDEO_MODEL.test(name)) {
    return 'video';
  }
  if (/(\/|^)(audio|speech|transcri|translat|tts|voice|realtime)\b/.test(path) || AUDIO_MODEL.test(name)) {
    return 'audio';
  }
  if (/(\/|^)(images?|image-edits|generations)\b|text2image|imagegen/.test(path) || IMAGE_MODEL.test(name)) {
    return 'image';
  }
  return null;
}

function num(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function secondsToMs(value) {
  if (value == null) return 0;
  if (typeof value === 'string' && value.trim() === '') return 0;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}

function isImageOutput(item, allowGenericUrl = false) {
  if (!item || typeof item !== 'object') return false;
  const type = String(item.type || item.kind || '').toLowerCase();
  if (type.includes('image')) return true;
  if (item.inlineData?.mimeType || item.inline_data?.mime_type) {
    return String(item.inlineData?.mimeType || item.inline_data?.mime_type).toLowerCase().startsWith('image/');
  }
  if (item.inlineData || item.inline_data) return false;
  if (item.b64_json || item.base64 || item.image_url || item.image) return true;
  // A generic url is common for citations and file links; only trust it on an
  // endpoint/model that is actually an image generator.
  return allowGenericUrl && Boolean(item.url);
}

function isVideoOutput(item) {
  if (!item || typeof item !== 'object') return false;
  const type = String(item.type || item.kind || '').toLowerCase();
  if (type.includes('video')) return true;
  if (item.inlineData?.mimeType || item.inline_data?.mime_type) {
    return String(item.inlineData?.mimeType || item.inline_data?.mime_type).toLowerCase().startsWith('video/');
  }
  return Boolean(item.video_url || item.videoUrl);
}

function countImages(items, allowGenericUrl = false) {
  if (!Array.isArray(items)) return 0;
  let count = 0;
  for (const item of items) {
    // Some image APIs return plain URL strings in `data`/`output` arrays.
    if (allowGenericUrl && typeof item === 'string' && item.trim()) {
      count += 1;
      continue;
    }
    if (isImageOutput(item, allowGenericUrl)) count += 1;
    const parts = item?.content?.parts;
    if (Array.isArray(parts)) {
      count += parts.filter((part) => isImageOutput({
        type: part.type,
        inlineData: part.inlineData,
        inline_data: part.inline_data,
        b64_json: part.b64_json,
        image_url: part.image_url,
      }, allowGenericUrl)).length;
    }
  }
  return count;
}

function sumVideoSeconds(items) {
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (const item of items) {
    if (!isVideoOutput(item)) continue;
    total += num(item.duration) || num(item.duration_seconds) || num(item.seconds);
  }
  return total;
}

function directNumber(object, keys) {
  if (!object || typeof object !== 'object') return 0;
  for (const key of keys) {
    const value = num(object[key]);
    if (value) return value;
  }
  return 0;
}

export function createMediaAccumulator({ pathname = '', model = '' } = {}) {
  const kind = inferMediaKind(pathname, model);
  let images = 0;
  let audioMs = 0;
  let videoMs = 0;
  let characters = 0;
  let observed = false;

  function observe(value, depth = 0) {
    if (!value || depth > 9) return;
    if (Array.isArray(value)) {
      for (const item of value) observe(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    observed = true;

    // Image/video outputs can appear on chat and Responses endpoints too, so these
    // scans are intentionally independent of the endpoint kind.
    const imageLists = [
      value.data, value.images, value.artifacts, value.output, value.results, value.outputs,
    ];
    for (const list of imageLists) {
      const count = countImages(list, kind === 'image');
      if (count > 0) images = Math.max(images, count);
    }
    if (Array.isArray(value.candidates)) {
      let count = 0;
      for (const candidate of value.candidates) {
        count += countImages(candidate?.content?.parts || [], kind === 'image');
      }
      if (count > 0) images = Math.max(images, count);
    }
    if (isImageOutput(value, kind === 'image')) images = Math.max(images, 1);

    const videoLists = [value.videos, value.generatedVideos, value.outputs, value.artifacts, value.data];
    for (const list of videoLists) {
      const seconds = sumVideoSeconds(list);
      if (seconds > 0) videoMs = Math.max(videoMs, secondsToMs(seconds));
    }
    if (isVideoOutput(value)) {
      const seconds = num(value.duration) || num(value.duration_seconds) || num(value.seconds);
      if (seconds > 0) videoMs = Math.max(videoMs, secondsToMs(seconds));
    }
    if (kind === 'video') {
      const topSeconds = directNumber(value, ['duration', 'video_duration', 'videoDuration', 'duration_seconds', 'durationSeconds', 'seconds']);
      if (topSeconds > 0) videoMs = Math.max(videoMs, secondsToMs(topSeconds));
      const topMs = directNumber(value, ['duration_ms', 'durationMs', 'video_ms', 'videoMs']);
      if (topMs > 0) videoMs = Math.max(videoMs, Math.round(topMs));
    }

    if (kind === 'audio') {
      // OpenAI's speech-to-text endpoint returns usage:{type:'duration',seconds:n},
      // while verbose transcription puts duration at the top level.  max() avoids
      // double-counting when both are present.
      const usage = value.usage;
      if (usage && (usage.type === 'duration' || /transcri|audio|speech/i.test(String(value.task || '')))) {
        const seconds = num(usage.seconds) || num(usage.duration);
        if (seconds > 0) audioMs = Math.max(audioMs, secondsToMs(seconds));
      }
      const topSeconds = directNumber(value, ['duration', 'audio_duration', 'audioDuration', 'duration_seconds', 'durationSeconds', 'seconds']);
      if (topSeconds > 0) audioMs = Math.max(audioMs, secondsToMs(topSeconds));
      const topMs = directNumber(value, ['duration_ms', 'durationMs', 'audio_ms', 'audioMs']);
      if (topMs > 0) audioMs = Math.max(audioMs, Math.round(topMs));
      const nestedAudioSeconds = num(value.audio?.duration)
        || num(value.audio?.duration_seconds)
        || num(value.audio?.durationSeconds);
      if (nestedAudioSeconds > 0) audioMs = Math.max(audioMs, secondsToMs(nestedAudioSeconds));
      const type = String(value.type || value.kind || '').toLowerCase();
      if (type.includes('audio')) {
        const seconds = num(value.duration) || num(value.duration_seconds) || num(value.seconds);
        if (seconds > 0) audioMs = Math.max(audioMs, secondsToMs(seconds));
      }
    } else if (kind !== 'video' && value.usage?.type === 'duration') {
      // Unknown endpoint but an explicit duration usage block: treat it as audio.
      const seconds = num(value.usage.seconds) || num(value.usage.duration);
      if (seconds > 0) audioMs = Math.max(audioMs, secondsToMs(seconds));
    }

    const chars = directNumber(value, [
      'characters', 'character_count', 'characterCount', 'input_characters',
      'inputCharacters', 'text_characters', 'textCharacters', 'billed_characters',
    ]);
    if (chars > 0) characters = Math.max(characters, Math.round(chars));
    if (value.usage && typeof value.usage === 'object') {
      const usageChars = directNumber(value.usage, [
        'characters', 'input_characters', 'text_characters', 'billed_characters',
      ]);
      if (usageChars > 0) characters = Math.max(characters, Math.round(usageChars));
    }

    for (const item of Object.values(value)) {
      if (item && typeof item === 'object') observe(item, depth + 1);
    }
  }

  return {
    observe,
    get kind() { return kind; },
    get hasMedia() { return observed && (images > 0 || audioMs > 0 || videoMs > 0 || characters > 0); },
    snapshot() {
      return { images, audioMs, videoMs, characters };
    },
  };
}
