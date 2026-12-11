function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function createOAuthRequest(
  endpoint: string,
  clientId: string,
  redirectUri: string,
  scope: string,
) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    ...(scope ? { scope } : {}),
  }).toString();
  return { url, state, verifier };
}

export function getOAuthCode(
  callback: string,
  redirectUri: string,
  state: string,
) {
  const result = new URL(callback);
  const expected = new URL(redirectUri);
  if (
    result.origin !== expected.origin ||
    result.pathname !== expected.pathname ||
    result.searchParams.get("state") !== state ||
    result.searchParams.has("error") ||
    !result.searchParams.get("code")
  ) {
    throw new Error("Invalid OAuth callback");
  }
  return result.searchParams.get("code")!;
}
