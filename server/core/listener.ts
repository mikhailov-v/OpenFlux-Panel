// Remote access must explicitly name its browser origin; Host/Origin checks stay enabled.
export function listener(env: NodeJS.ProcessEnv) {
  const port = Number(env.PANEL_PORT ?? env.PANEL_PREVIEW_PORT ?? '18082');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid panel port');
  const host = env.PANEL_HOST ?? '127.0.0.1';
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.split('.').some((n) => Number(n) > 255))
    throw Error('Invalid panel IPv4 listen address');
  const origin = env.PANEL_ORIGIN;
  if (host !== '127.0.0.1' && !origin) throw Error('PANEL_ORIGIN is required for LAN access');
  if (origin) {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password)
      throw Error('Invalid panel origin');
  }
  return { host, port, origin };
}
