// Same Windows DNS fix as backend/src/config/dns.ts, for the standalone scripts.
import dns from 'node:dns';
import { spawnSync } from 'node:child_process';

export function ensureDnsServers(log = () => undefined) {
  if (process.platform !== 'win32') return null;
  const current = dns.getServers();
  if (!(current.length === 1 && current[0] === '127.0.0.1')) return null;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object { $_.ServerAddresses }).ServerAddresses'], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  const servers = [...new Set((r.stdout ?? '').split(/\s+/).filter((s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && !s.startsWith('127.')))];
  if (!servers.length) return null;
  dns.setServers(servers);
  log(`DNS: using the active adapter's servers (${servers.join(', ')}) because Node could not read the Windows DNS settings`);
  return servers;
}
