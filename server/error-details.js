// API responses and persisted jobs share a 2 KiB limit on structured diagnostics.
/**
 * @param {unknown} value
 * @returns {import('../types/contracts.js').JsonObject | undefined}
 */
export function boundedErrorDetails(value) {
  try {
    if (
      !value ||
      typeof value !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    )
      return undefined;
    const json = JSON.stringify(value);
    if (!json || Buffer.byteLength(json, 'utf8') > 2048) return undefined;
    const details = JSON.parse(json);
    return details && typeof details === 'object' && !Array.isArray(details) ? details : undefined;
  } catch {
    return undefined;
  }
}
