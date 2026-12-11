'use strict';

const commandPrefix = require('./commandPrefix');
const stickers = require('../features').stickers;
const logger = require('../logger');

const STICKER_COMMAND = /^(?:sticker|s|tosticker|tos)$/i;
const menuCommands = ['sticker', 's', 'tosticker', 'tos'];
const usageText = 'Send or reply to an image or video with `sticker` / `tosticker` (or `s` / `tos`) to convert it. Short videos become animated stickers with sound when possible.';

async function route(ctx, input) {
  const parsed = commandPrefix.parseCommand(input);
  if (!STICKER_COMMAND.test(parsed.text.trim())) return { handled: false };
  if (commandPrefix.needsPrefix(parsed)) {
    return { handled: true, text: `Use your command prefix: \`${parsed.prefix}sticker\` or \`${parsed.prefix}s\`.` };
  }
  if (['imageMessage', 'videoMessage'].includes(ctx.messageMeta?.quotedMediaType)) {
    return { handled: false };
  }
  return { handled: true, text: usageText };
}

async function handleMedia(_ctx, input, imageBuffer, videoBuffer) {
  const parsed = commandPrefix.parseCommand(input);
  const command = parsed.text.trim();
  if (!STICKER_COMMAND.test(command)) return { handled: false };
  if (commandPrefix.needsPrefix(parsed)) {
    return { handled: true, text: `Use your command prefix: \`${parsed.prefix}sticker\` or \`${parsed.prefix}s\`.` };
  }
  if (!imageBuffer && !videoBuffer) {
    return { handled: true, text: usageText };
  }

  if (imageBuffer) {
    const stickerBuffer = await stickers.bufferToSticker(imageBuffer);
    return stickerBuffer
      ? { handled: true, stickerBuffer }
      : { handled: true, text: 'I could not read that image. Try a different image format.' };
  }

  try {
    const out = await stickers.makeVideoSticker(videoBuffer, { seconds: 10 });
    return {
      handled: true,
      stickerBuffer: out.stickerBuffer,
      audioBuffer: out.audioBuffer || null,
      isAnimated: true,
      seconds: out.seconds || 10,
    };
  } catch (e) {
    logger.warn({ err: e.message }, 'video sticker conversion failed');
    return {
      handled: true,
      text: e.code === 'STICKER_TOO_LARGE'
        ? e.message
        : 'I could not convert that video. Try a supported video file and make sure FFmpeg is available.',
    };
  }
}

module.exports = { route, handleMedia, menuCommands };
