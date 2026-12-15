/** The `code` of a Node.js system error (such as `ENOENT`), or null when the error has no string code. */
export function errorCode(error: unknown): string | null {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;
}
