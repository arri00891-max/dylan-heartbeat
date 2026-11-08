"use strict";

const { sanitizeText } = require("./placeholder_image_examples");

// Wake-up flattens history into system/user text, so the chat helper's
// assistant-role/model gate does not apply here. Reuse its exact-placeholder
// Markdown guard on this outbound transcript without altering stored history.
function prepareWakeTextMessages(messages) {
  return messages.map(message => {
    if (typeof message?.content !== "string") return message;
    const content = sanitizeText(message.content);
    return content === message.content ? message : { ...message, content };
  });
}

module.exports = { prepareWakeTextMessages };
