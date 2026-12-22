export interface UserMetadata {
  readonly ynabUserId: string;
  readonly lastToken: TokenSnapshot;
}

export interface TokenSnapshot {
  readonly access_token: string;
  readonly token_type: string;
  readonly expires_at: number;
  readonly refresh_token: string;
}

/**
 * Whether the token is valid for at least `minimumMs` more milliseconds. Tokens
 * with no recorded expiry (older stored tokens lack one) never are.
 */
export function hasTimeRemaining(
  token: Partial<TokenSnapshot>,
  minimumMs: number,
): boolean {
  if (token.expires_at === undefined) return false;

  return token.expires_at - Date.now() >= minimumMs;
}
