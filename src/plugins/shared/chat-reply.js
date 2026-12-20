'use strict';

/**
 * Shared chat-reply helpers for plugins.
 *
 * The chatReply contract (wired in index.js onChatReady):
 *   twitch(text)               — Twitch chat
 *   youtube(text)              — every active YouTube live session
 *   youtubeSession(videoId, text) — one YouTube live session
 *
 * replyFor(chatReply, msg) returns the sender for the chat a pipeline
 * message came from: the exact YouTube session when the message carries a
 * videoId, the platform broadcast otherwise. null when no sender is wired.
 */

/**
 * @param {{twitch?: Function, youtube?: Function, youtubeSession?: Function}} chatReply
 * @param {{platform: string, videoId?: string}} msg
 * @returns {((text: string) => any) | null}
 */
function replyFor(chatReply, msg) {
  if (!chatReply) return null;
  if (msg?.platform === 'youtube' && msg.videoId && typeof chatReply.youtubeSession === 'function') {
    const videoId = msg.videoId;
    return (text) => chatReply.youtubeSession(videoId, text);
  }
  const send = chatReply[msg?.platform];
  return typeof send === 'function' ? send : null;
}

/**
 * Fire-and-forget chat send: never throws, never rejects. Production senders
 * are promise-wrapped, but a plain (or missing) sender must not break the
 * message pipeline.
 */
function sendSafe(send, log, text) {
  if (typeof send !== 'function') return;
  try {
    Promise.resolve(send(text)).catch(e => log.error('[chat-reply] send failed:', e?.message ?? e));
  } catch (err) {
    log.error('[chat-reply] send threw:', err?.message ?? err);
  }
}

/**
 * Nightbot-style cooldown gate: one shared window per key, not per user.
 *
 * @param {Map<string, number>} store  key → epoch ms of last acceptance
 * @param {string}  key               cooldown bucket (e.g. the command name)
 * @param {number}  cooldownMs        window length
 * @param {{ bypass?: boolean }} [opts] bypass skips the gate and still resets
 * @returns {{ ok: boolean, remainingMs: number, sinceMs: number }}
 */
function checkCooldown(store, key, cooldownMs, opts = {}) {
  const now = Date.now();
  const last = store.get(key) ?? 0;
  const sinceMs = last ? now - last : Infinity;
  const remainingMs = Math.max(0, cooldownMs - sinceMs);
  if (last && remainingMs > 0 && !opts.bypass) {
    return { ok: false, remainingMs, sinceMs };
  }
  store.set(key, now);
  return { ok: true, remainingMs: 0, sinceMs };
}

module.exports = { replyFor, sendSafe, checkCooldown };
