/**
 * Text to show the user for a caught error. Errors thrown in the main process arrive wrapped as
 * "Error invoking remote method 'channel': Error: <message>"; strip that so only the message shows.
 */
export function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  return raw.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
}
