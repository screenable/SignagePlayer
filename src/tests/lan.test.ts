import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultRouteInterface, hasCable, parseDevices, pickDevice } from '../lan.js';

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

test('Kabel wird am NetworkManager-Zustand erkannt', () => {
  assert.equal(hasCable('unavailable'), false);
  assert.equal(hasCable('unmanaged'), false);
  assert.equal(hasCable('disconnected'), true);
  assert.equal(hasCable('connecting (getting IP configuration)'), true);
  assert.equal(hasCable('connected'), true);
});

test('Verbundene Ethernet-Schnittstelle wird bevorzugt', () => {
  assert.equal(pickDevice(parseDevices(devices))?.device, 'enp2s0');
  assert.equal(pickDevice(parseDevices(`${devices}eno1:ethernet:connected\n`))?.device, 'eno1');
  assert.equal(pickDevice(parseDevices('enp1s0:ethernet:unavailable\n'))?.device, 'enp1s0');
  assert.equal(pickDevice(parseDevices('wlp2s0:wifi:connected\n')), null);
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
});
