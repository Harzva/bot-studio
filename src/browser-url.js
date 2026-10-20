'use strict';

// URL projection for the new browser observation and audit surfaces. Fragments
// may contain OAuth credentials or private app state, so never publish them.
function publicBrowserURL(value) {
  try {
    const url = new URL(value);
    url.username = ''; url.password = ''; url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|password|code|credential|session|authorization|^auth$|^key$|api[_-]?key/i.test(key)) url.searchParams.set(key, '[redacted]');
    }
    return url.toString();
  } catch (_) { return ''; }
}

function publicBrowserData(value, depth = 0) {
  if (depth > 8) return '[过深]';
  if (Array.isArray(value)) return value.map(item => publicBrowserData(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /url$/i.test(key) && typeof item === 'string' ? publicBrowserURL(item) : publicBrowserData(item, depth + 1)]));
  return value;
}

module.exports = { publicBrowserURL, publicBrowserData };
