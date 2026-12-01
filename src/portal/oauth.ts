const discordApi = 'https://discord.com/api/v10';

export interface OAuth {
  authorizeUrl(options: { clientId: string; redirectUri: string; state: string; challenge: string }): string;
  /** Exchange an authorization code and return the Discord user ID it belongs to. */
  identify(options: { clientId: string; clientSecret: string; redirectUri: string; code: string; verifier: string }): Promise<string>;
}

export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthError';
  }
}

export function discordOAuth(fetchImpl: typeof fetch = fetch): OAuth {
  return {
    authorizeUrl({ clientId, redirectUri, state, challenge }) {
      const url = new URL('https://discord.com/oauth2/authorize');
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        scope: 'identify',
        redirect_uri: redirectUri,
        state,
        prompt: 'consent',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();
      return url.toString();
    },

    async identify({ clientId, clientSecret, redirectUri, code, verifier }) {
      const tokenResponse = await fetchImpl(`${discordApi}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: verifier,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokenResponse.ok) throw new OAuthError(`Discord sign-in was rejected (HTTP ${tokenResponse.status}).`);
      const token = await tokenResponse.json() as { access_token?: unknown; token_type?: unknown };
      if (typeof token.access_token !== 'string' || !token.access_token
        || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer') {
        throw new OAuthError('Discord sign-in returned no usable access token.');
      }

      const userResponse = await fetchImpl(`${discordApi}/users/@me`, {
        headers: { authorization: `Bearer ${token.access_token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!userResponse.ok) throw new OAuthError(`Discord did not return your account (HTTP ${userResponse.status}).`);
      const user = await userResponse.json() as { id?: unknown };
      if (typeof user.id !== 'string' || !/^\d{15,22}$/.test(user.id)) throw new OAuthError('Discord returned an invalid account.');
      return user.id;
    },
  };
}
