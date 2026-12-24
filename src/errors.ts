/** An error as it may be stored and shown: no addresses, tokens or long replies. */
export function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : 'Unknown error')
    .replace(/https?:\/\/\S+/g, '[redacted-url]')
    .replace(/(?:bearer\s+)[\w.-]+/gi, 'Bearer [redacted]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]+/g, '[bot-token]').slice(0, 350);
}
