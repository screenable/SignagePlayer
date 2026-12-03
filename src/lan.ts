import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { errorText, log } from './log.js';

const exec = promisify(execFile);
const CACHE_MS = 15_000;
const TIMEOUT_MS = 5000;
// Ziele für den Internettest; einer muss über die LAN-Schnittstelle antworten.
// Feste IP-Adressen, damit der Test nicht vom (evtl. über LTE laufenden) DNS abhängt.
const CHECK_URLS = ['http://1.1.1.1/', 'http://8.8.8.8/', 'http://[2606:4700:4700::1111]/'];

export type Lan = {
  // Mindestens eine kabelgebundene Ethernet-Schnittstelle vorhanden.
  present: boolean;
  device: string | null;
  // Kabel steckt (Link vorhanden, aus /sys/class/net/<if>/carrier).
  cable: boolean;
  // no-cable, connecting (bezieht Adresse), no-address, connected
  state: string | null;
  address: string | null;
  // Antwort aus dem Internet über diese Schnittstelle; null = nicht geprüft.
  internet: boolean | null;
  // Standardroute läuft über LAN (sonst z. B. über LTE).
  primary: boolean;
  // Worüber das Gerät gerade ins Internet geht (IPv4-Standardroute).
  uplink: Uplink;
  error: string | null;
};

export type Uplink = 'lan' | 'lte' | 'wlan' | 'other' | null;

const none = (uplink: Uplink = null, error: string | null = null): Lan => ({ present: false, device: null, cable: false, state: null, address: null, internet: null, primary: false, uplink, error });

// Art der Schnittstelle, über die die Standardroute läuft. Mobilfunkmodems
// erscheinen als wwan* bzw. ohne Ethernet-Header (raw-ip, PPP).
export function uplinkKind(name: string | null, lanDevice: string | null, interfaces: Interface[]): Uplink {
  if (!name) return null;
  if (name === lanDevice) return 'lan';
  const iface = interfaces.find(i => i.name === name);
  if (iface?.wireless || /^wl/.test(name)) return 'wlan';
  if (/^(ww|ppp)/.test(name) || (iface && iface.type !== 1)) return 'lte';
  return 'other';
}

type Device = { device: string; type: string; state: string };
export type Interface = { name: string; physical: boolean; type: number; wireless: boolean; carrier: boolean };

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

// Kabelgebundenes Ethernet: echtes Gerät (kein Bridge/veth/Docker), ARPHRD_ETHER,
// kein WLAN und kein Mobilfunk-Netzport.
export function isWired(iface: Interface): boolean {
  return iface.physical && iface.type === 1 && !iface.wireless && !/^(ww|wl)/.test(iface.name);
}

// Bevorzugt eine Schnittstelle mit Kabel, sonst die erste.
export function pickInterface(interfaces: Interface[]): Interface | null {
  const wired = interfaces.filter(isWired).sort((a, b) => a.name.localeCompare(b.name));
  return wired.find(i => i.carrier) || wired[0] || null;
}

// Schnittstellen mit IPv4-Routen in `/proc/net/route` (also mit Adresse).
export function routedInterfaces(table: string): Set<string> {
  return new Set(table.split('\n').slice(1).map(line => line.trim().split(/\s+/)[0]).filter((name): name is string => !!name));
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

const SYS_NET = '/sys/class/net';

async function sysInterfaces(): Promise<Interface[]> {
  const read = (name: string, file: string) => readFile(join(SYS_NET, name, file), 'utf8').then(v => v.trim(), () => null);
  const exists = (name: string, file: string) => access(join(SYS_NET, name, file)).then(() => true, () => false);
  return Promise.all((await readdir(SYS_NET)).map(async name => ({
    name,
    physical: await exists(name, 'device'),
    type: Number(await read(name, 'type')),
    wireless: await exists(name, 'wireless') || await exists(name, 'phy80211'),
    // Bei abgeschalteter Schnittstelle liefert carrier einen Fehler: kein Link.
    carrier: await read(name, 'carrier') === '1',
  })));
}

async function nmcli(args: string[]): Promise<string> {
  const { stdout } = await exec('nmcli', ['-t', ...args], { timeout: TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
  return stdout;
}

// Eine HTTP-Anfrage per curl, an die Schnittstelle gebunden (SO_BINDTODEVICE).
// Anders als ping braucht das keine ICMP-Rechte, die dem abgeschotteten
// API-Dienst fehlen. Jede HTTP-Antwort, auch eine Umleitung, zählt als Internet.
async function reach(device: string, url: string): Promise<void> {
  await exec('curl', ['-sS', '-g', '-o', '/dev/null', '--connect-timeout', '3', '--max-time', '4', '--interface', device, url], { timeout: TIMEOUT_MS });
}

let checkWarned = false;

async function internet(device: string): Promise<boolean> {
  try {
    await Promise.any(CHECK_URLS.map(url => reach(device, url)));
    return true;
  } catch (error) {
    const errors = (error instanceof AggregateError ? error.errors : [error]) as (NodeJS.ErrnoException & { stderr?: string })[];
    // Nur Fehler protokollieren, die auf ein Problem des Tests selbst hindeuten,
    // nicht ein fehlendes Internet (Timeout, Verbindung abgelehnt).
    const broken = errors.find(e => e.code === 'ENOENT' || /bind|permission|not permitted/i.test(e.stderr || ''));
    if (broken && !checkWarned) {
      checkWarned = true;
      log('warn', 'lan_check_failed', { error: broken.code === 'ENOENT' ? 'curl ist nicht installiert.' : (broken.stderr || '').trim() });
    }
    return false;
  }
}

async function query(): Promise<Lan> {
  let interfaces: Interface[];
  try {
    interfaces = await sysInterfaces();
  } catch (error) {
    log('warn', 'lan_query_failed', { error: errorText(error) });
    return none(null, 'Netzwerkstatus nicht abrufbar.');
  }
  const iface = pickInterface(interfaces);
  let routes = '';
  try { routes = await readFile('/proc/net/route', 'utf8'); } catch { /* ohne Routentabelle unbekannt */ }
  const route = defaultRouteInterface(routes);
  const uplink = uplinkKind(route, iface?.name ?? null, interfaces);
  if (!iface) return none(uplink);
  const routed = routedInterfaces(routes).has(iface.name);
  // NetworkManager liefert nur Zusatzinformationen; die Schnittstelle kann auch
  // von ifupdown verwaltet werden ("unmanaged").
  let nmState = '';
  let address: string | null = null;
  if (iface.carrier) {
    try { nmState = shortState(parseDevices(await nmcli(['-f', 'DEVICE,TYPE,STATE', 'device'])).find(d => d.device === iface.name)?.state || ''); } catch { /* optional */ }
    try {
      const line = (await nmcli(['-f', 'IP4.ADDRESS', 'device', 'show', iface.name])).split('\n').find(l => l.startsWith('IP4.ADDRESS'));
      address = line?.slice(line.indexOf(':') + 1).split('/')[0] || null;
    } catch { /* optional */ }
  }
  const internetOk = iface.carrier ? await internet(iface.name) : null;
  const state = !iface.carrier ? 'no-cable'
    : routed || address || internetOk ? 'connected'
    : nmState === 'connecting' ? 'connecting'
    : 'no-address';
  return {
    present: true,
    device: iface.name,
    cable: iface.carrier,
    state,
    address,
    internet: internetOk,
    primary: route === iface.name,
    uplink,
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
