/**
 * Narrows a channel-specific env var (optional in the schema). parseEnv
 * already requires the active channel's variables, so this only fails if code
 * for the other channel runs. The message names the variable, never a value.
 */
export function requireVar<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name} is not set for the active CHANNEL`);
  return value;
}
