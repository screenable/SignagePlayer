import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { errorText, log } from './log.js';

const exec = promisify(execFile);
const CACHE_MS = 15_000;
const TIMEOUT_MS = 5000;
// Ziele für den Internettest; einer muss über die LAN-Schnittstelle antworten.
const PING_HOSTS = ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'];

export type Lan = {
  // Mindestens eine Ethernet-Schnittstelle vorhanden.
  present: boolean;
  device: string | null;
  // Kabel steckt (Link vorhanden).
  cable: boolean;
  // NetworkManager-Zustand: connected, connecting, disconnected, unavailable, unmanaged …
  state: string | null;
  address: string | null;
  // Antwort aus dem Internet über diese Schnittstelle; null = nicht geprüft.
  internet: boolean | null;
  // Standardroute läuft über LAN (sonst z. B. über LTE).
  primary: boolean;
  error: string | null;
};

const none = (error: string | null = null): Lan => ({ present: false, device: null, cable: false, state: null, address: null, internet: null, primary: false, error });

type Device = { device: string; type: string; state: string };

// `nmcli -t -f DEVICE,TYPE,STATE device` mit LC_ALL=C, z. B. "enp1s0:ethernet:connected".
export function parseDevices(output: string): Device[] {
  return output.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const [device = '', type = '', ...rest] = line.split(/(?<!\\):/).map(part => part.replaceAll('\\:', ':'));
    return { device, type, state: rest.join(':') };
  });
}

// Kurzform des Zustands, z. B. "connecting (getting IP configuration)" → "connecting".
function shortState(state: string): string {
  return state.split(' ')[0] || state;
}

// Ein Kabel steckt, sobald NetworkManager die Schnittstelle nicht mehr als
// "unavailable" (kein Link) führt.
export function hasCable(state: string): boolean {
  const short = shortState(state);
  return short !== 'unavailable' && short !== 'unmanaged' && short !== 'unknown' && short !== '';
}

// Bevorzugt eine verbundene Schnittstelle, dann eine mit Kabel, sonst die erste.
export function pickDevice(devices: Device[]): Device | null {
  const wired = devices.filter(d => d.type === 'ethernet');
  return wired.find(d => shortState(d.state) === 'connected')
    || wired.find(d => hasCable(d.state))
    || wired[0]
    || null;
}

// `/proc/net/route`: Schnittstelle der IPv4-Standardroute mit der kleinsten Metrik.
export function defaultRouteInterface(table: string): string | null {
  let best: { iface: string; metric: number } | null = null;
  for (const line of table.split('\n').slice(1)) {
    const [iface, destination, , flags, , , metric, mask] = line.trim().split(/\s+/);
    if (!iface || destination !== '00000000' || mask !== '00000000') continue;
    if (!(parseInt(flags || '0', 16) & 0x1)) continue;
    const value = Number(metric);
    if (!best || value < best.metric) best = { iface, metric: value };
  }
  return best?.iface ?? null;
}

async function nmcli(args: string[]): Promise<string> {
  const { stdout } = await exec('nmcli', ['-t', ...args], { timeout: TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
  return stdout;
}

async function ping(device: string, host: string): Promise<void> {
  await exec('ping', ['-n', '-q', '-c', '1', '-W', '2', '-I', device, host], { timeout: TIMEOUT_MS });
}

let pingWarned = false;

async function internet(device: string): Promise<boolean> {
  try {
    await Promise.any(PING_HOSTS.map(host => ping(device, host)));
    return true;
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error];
    const denied = errors.find(e => /not permitted|permission denied/i.test(String((e as { stderr?: string }).stderr || '')));
    if (denied && !pingWarned) {
      pingWarned = true;
      log('warn', 'lan_ping_denied', { error: String((denied as { stderr?: string }).stderr).trim() });
    }
    return false;
  }
}

async function query(): Promise<Lan> {
  let device: Device | null;
  try {
    device = pickDevice(parseDevices(await nmcli(['-f', 'DEVICE,TYPE,STATE', 'device'])));
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === 'ENOENT') return none('NetworkManager (nmcli) ist nicht installiert.');
    log('warn', 'lan_query_failed', { error: (err.stderr || errorText(error)).trim() });
    return none('Netzwerkstatus nicht abrufbar.');
  }
  if (!device) return none();
  const state = shortState(device.state);
  const cable = hasCable(device.state);
  let address: string | null = null;
  if (state === 'connected') {
    try {
      const line = (await nmcli(['-f', 'IP4.ADDRESS', 'device', 'show', device.device])).split('\n').find(l => l.startsWith('IP4.ADDRESS'));
      address = line?.slice(line.indexOf(':') + 1).split('/')[0] || null;
    } catch { /* Adresse ist nur Zusatzinformation. */ }
  }
  let primary = false;
  try { primary = defaultRouteInterface(await readFile('/proc/net/route', 'utf8')) === device.device; } catch { /* ohne Routentabelle unbekannt */ }
  return {
    present: true,
    device: device.device,
    cable,
    state,
    address,
    internet: state === 'connected' ? await internet(device.device) : null,
    primary,
    error: null,
  };
}

let cache: { at: number; value: Lan } | null = null;
let pending: Promise<Lan> | null = null;

// Wie beim Modem: höchstens eine Abfrage gleichzeitig, Ergebnis kurz zwischengespeichert.
export function lanStatus(): Promise<Lan> {
  if (cache && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.value);
  pending ??= query().then(value => { cache = { at: Date.now(), value }; return value; }).finally(() => { pending = null; });
  return pending;
}
