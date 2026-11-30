// Unambiguous, domain-separated HMAC inputs shared by the watcher and the extension.
// No library or Node APIs: this module also runs in the extension service worker.
export const transcript = (kind: 'hello' | 'call' | 'reply', port: string, ...fields: unknown[]) =>
  JSON.stringify(['crossfeed-studio-v1', kind, port, ...fields]);
export const isChallenge = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
