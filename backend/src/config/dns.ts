import dns from 'node:dns';
import { spawnSync } from 'node:child_process';

/**
 * Windows fix for mongodb+srv:// (MongoDB Atlas) connection strings.
 *
 * Node resolves SRV/TXT records with its own DNS client (c-ares). On some
 * Windows machines c-ares cannot read the system DNS configuration and falls
 * back to 127.0.0.1, where nothing answers, so every Atlas connection fails
 * with "querySrv ECONNREFUSED" although Windows itself resolves the name fine.
 * Ordinary host lookups are unaffected (they use the OS resolver).
 *
 * When, and only when, that fallback is detected, this asks Windows for the
 * DNS servers of the active network adapters and gives them to Node.
 */
export function ensureDnsServers(log: (msg: string) => void = () => undefined): string[] | null {
  if (process.platform !== 'win32') return null;
  const current = dns.getServers();
  if (!(current.length === 1 && current[0] === '127.0.0.1')) return null;
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object { $_.ServerAddresses }).ServerAddresses'],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true },
  );
  const servers = [...new Set((r.stdout ?? '').split(/\s+/).filter((s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && !s.startsWith('127.')))];
  if (!servers.length) {
    log('DNS: Node fell back to 127.0.0.1 and Windows reported no DNS servers; mongodb+srv:// lookups may fail');
    return null;
  }
  dns.setServers(servers);
  log(`DNS: Node could not read the Windows DNS settings; using the active adapter's servers (${servers.join(', ')})`);
  return servers;
}
