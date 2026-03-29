/**
 * background.js — Service worker.
 *
 * No module-level state: this worker is killed between events.
 * All persistent state lives in chrome.storage.session or chrome.storage.local.
 *
 * Responsibilities:
 *  1. Storage proxy — content scripts cannot reliably access chrome.storage
 *     directly; they send messages here instead.
 */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === 'storage_get') {
    chrome.storage.session.get(msg.key)
      .then(result => sendResponse(result))
      .catch(() => sendResponse({}));
    return true; // keep channel open for async response
  }

  if (msg.action === 'storage_set') {
    chrome.storage.session.set(msg.data)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});
