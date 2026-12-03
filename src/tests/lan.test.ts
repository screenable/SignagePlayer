import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultRouteInterface, isWired, uplinkKind, parseDevices, pickInterface, routedInterfaces, type Interface } from '../lan.js';

// `nmcli -t -f DEVICE,TYPE,STATE device` mit LC_ALL=C.
const devices = `wlp2s0:wifi:connected
cdc-wdm0:gsm:connected
enp1s0:ethernet:unavailable
enp2s0:ethernet:connecting (getting IP configuration)
docker0:bridge:connected (externally)
lo:loopback:connected (externally)
`;

test('nmcli-Geräteliste wird gelesen', () => {
  const parsed = parseDevices(devices);
  assert.equal(parsed.length, 6);
  assert.deepEqual(parsed[3], { device: 'enp2s0', type: 'ethernet', state: 'connecting (getting IP configuration)' });
  assert.deepEqual(parseDevices('a\\:b:ethernet:connected\n')[0], { device: 'a:b', type: 'ethernet', state: 'connected' });
});

const iface = (name: string, extra: Partial<Interface> = {}): Interface => ({ name, physical: true, type: 1, wireless: false, carrier: false, ...extra });

test('Nur kabelgebundenes Ethernet zählt', () => {
  assert.equal(isWired(iface('enp1s0')), true);
  assert.equal(isWired(iface('docker0', { physical: false })), false);
  assert.equal(isWired(iface('veth12ab', { physical: false })), false);
  assert.equal(isWired(iface('wlp2s0', { wireless: true })), false);
  assert.equal(isWired(iface('wwan0', { type: 65534 })), false);
  assert.equal(isWired(iface('wwan1')), false);
  assert.equal(isWired(iface('lo', { physical: false, type: 772 })), false);
});

test('Schnittstelle mit Kabel wird bevorzugt, unabhängig von NetworkManager', () => {
  assert.equal(pickInterface([iface('enp1s0'), iface('enp2s0', { carrier: true }), iface('wlp3s0', { wireless: true, carrier: true })])?.name, 'enp2s0');
  assert.equal(pickInterface([iface('enp2s0'), iface('enp1s0')])?.name, 'enp1s0');
  assert.equal(pickInterface([iface('docker0', { physical: false, carrier: true })]), null);
});

test('Standardroute mit kleinster Metrik', () => {
  const table = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
wwan0\t00000000\t0100000A\t0003\t0\t0\t600\t00000000\t0\t0\t0
enp1s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0
enp1s0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0
`;
  assert.equal(defaultRouteInterface(table), 'enp1s0');
  assert.equal(defaultRouteInterface(table.replace('\t100\t00000000', '\t700\t00000000')), 'wwan0');
  assert.equal(defaultRouteInterface('Iface\tDestination\n'), null);
  assert.deepEqual([...routedInterfaces(table)].sort(), ['enp1s0', 'wwan0']);
});

test('Art der genutzten Verbindung', () => {
  const list = [iface('enp1s0', { carrier: true }), iface('wwan0', { type: 65534 }), iface('wlp2s0', { wireless: true }), iface('enx0011', {})];
  assert.equal(uplinkKind('enp1s0', 'enp1s0', list), 'lan');
  assert.equal(uplinkKind('wwan0', 'enp1s0', list), 'lte');
  assert.equal(uplinkKind('ppp0', 'enp1s0', list), 'lte');
  assert.equal(uplinkKind('wlp2s0', 'enp1s0', list), 'wlan');
  assert.equal(uplinkKind('enx0011', 'enp1s0', list), 'other');
  assert.equal(uplinkKind(null, 'enp1s0', list), null);
});
