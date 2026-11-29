/**
 * The parts of each RPC URL that can carry a credential: the path and query
 * (Alchemy's key is the path) and any user:password. viem copies the whole URL
 * into its error messages, and errors are logged as they are, so a log line
 * must never hold these.
 */
function secretsOf(raw: string): string[] {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return [raw]
  }
  const secrets = [`${url.pathname}${url.search}`, raw.slice(raw.indexOf(url.host) + url.host.length)]
  if (url.username || url.password) secrets.push(raw.slice(raw.indexOf('//') + 2, raw.indexOf(url.host)))
  return secrets.filter((secret) => secret.length > 1)
}

/** A pino `streamWrite` hook that blanks every credential in `rpcUrls` out of each log line. */
export function scrubRpcUrls(rpcUrls: string[]): (line: string) => string {
  // Longest first, so a secret that contains another is replaced whole.
  const secrets = [...new Set(rpcUrls.flatMap(secretsOf))].sort((a, b) => b.length - a.length)
  return (line) => secrets.reduce((out, secret) => out.replaceAll(secret, '…'), line)
}
