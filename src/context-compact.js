'use strict';

function compactContext(messages, options = {}) {
  const {
    maxChars = 30000,
    keepRecent = 8,
    minKeep = 2,
  } = options;

  if (messages.length <= keepRecent) {
    return {
      messages,
      summary: '',
      compacted: false,
      originalCount: messages.length,
      keptCount: messages.length,
    };
  }

  const kept = [];
  let keptChars = 0;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const messageChars = messages[i].text.length;
    if (kept.length >= minKeep && keptChars + messageChars > maxChars) {
      break;
    }
    kept.unshift(messages[i]);
    keptChars += messageChars;
  }

  if (kept.length === messages.length) {
    return {
      messages,
      summary: '',
      compacted: false,
      originalCount: messages.length,
      keptCount: messages.length,
    };
  }

  const removedCount = messages.length - kept.length;
  const summary = messages
    .slice(0, removedCount)
    .map((message) => message.text.slice(0, 80))
    .join('\n');

  return {
    messages: kept,
    summary,
    compacted: true,
    originalCount: messages.length,
    keptCount: kept.length,
  };
}

module.exports = { compactContext };
