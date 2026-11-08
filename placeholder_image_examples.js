"use strict";

// Some relays extract Markdown data images from assistant prose, including
// code examples. A literal ellipsis is not an image. Neutralize only that
// known placeholder on the outbound copy; leave real images and history alone.
function sanitizeText(text) {
  if (typeof text !== "string") return text;
  return text.replace(
    /(!\[[^\]\r\n]*\]\(\s*<?)data:(image\/[\w.+-]+;base64,(?:\.{3}|…))(?=>?\s*\))/gi,
    "$1data-example:$2"
  );
}

function sanitizeMessage(message) {
  if (message?.role !== "assistant") return message;
  const content = message.content;
  if (typeof content === "string") {
    const clean = sanitizeText(content);
    return clean === content ? message : { ...message, content: clean };
  }
  if (!Array.isArray(content)) return message;
  let changed = false;
  const clean = content.map(part => {
    if (!part || !["text", "output_text"].includes(part.type) || typeof part.text !== "string") return part;
    const text = sanitizeText(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...message, content: clean } : message;
}

function prepareRelayMessages(messages, upstream, model) {
  if (upstream !== "apia" || typeof model !== "string" || !model.includes("argon")) return messages;
  return messages.map(sanitizeMessage);
}

module.exports = { sanitizeText, prepareRelayMessages };
