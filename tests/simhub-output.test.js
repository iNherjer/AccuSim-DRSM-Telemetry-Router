'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { crc32 } = require('node:zlib');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { SimHubOutput, definition, PACKET_BYTES } = require('../lib/simhub-output');
const { writeDefinition } = require('../lib/simhub-integration');
const { TelemetryRuntime, sourceSignature } = require('../lib/telemetry-runtime');
const { buildDefaultConfig } = require('../lib/catalog');

const close = (actual, expected) => assert(Math.abs(actual - expected) < 0.0001, `${actual} != ${expected}`);

test('definition signatures match SDK CRC32 with stable field IDs and wire types', () => {
  // SDK reference vector from a generated External Sim sender. Signatures do
  // not depend on JSON indentation, field descriptions or the selected port.
  const reference = `ProtocolVersion:1${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 16]
    .map((id) => `|Standard;${id};n:8`).join('')}`;
  assert.equal(crc32(Buffer.from(reference)), 0xd4c50473);
  assert.equal(crc32(Buffer.from(definition.UniqueId)), definition.GameSignature);
  const fields = [
    ['YawDegrees', 0, 'n:8'], ['PitchDegrees', 1, 'n:8'], ['RollDegrees', 2, 'n:8'],
    ['YawRateDegreesPerSecond', 3, 'n:8'], ['PitchRateDegreesPerSecond', 4, 'n:8'],
    ['RollRateDegreesPerSecond', 5, 'n:8'], ['LocalSurgeMs2', 6, 'n:8'],
    ['LocalSwayMs2', 7, 'n:8'], ['LocalHeaveMs2', 8, 'n:8'],
    ['FlightIsOnGround', 15, 'n:2'], ['SpeedKmh', 16, 'n:8'],
    ['VehicleName', 18, 's:256'], ['EngineRpm', 25, 'n:8']
  ];
  assert.deepEqual(definition.TelemetryDefinition.Fields.map((field) => field.FieldType), fields.map(([name]) => name));
  const signature = `ProtocolVersion:1${fields.map(([, id, wire]) => `|Standard;${id};${wire}`).join('')}`;
  assert.equal(crc32(Buffer.from(signature)), definition.TelemetrySignature);
});

test('packed sender uses SDK offsets, independent counters, SI units and explicit axis conventions', () => {
  const sender = new SimHubOutput();
  const buffer = sender.encode({
    yaw: -Math.PI / 2, pitch: Math.PI / 6, roll: Math.PI / 4,
    ang_vel: [Math.PI / 6, Math.PI / 4, Math.PI / 2],
    acc: [0.2, 0.3, 1.5], ias: 50, rpm_left: 2400, name: 'Comanche'
  }, { active: true, heaveAvailable: true, heaveReferenceG: 1, onGround: true, sessionTime: 123.5 });
  assert.equal(buffer.length, 356);
  assert.equal(buffer.length, PACKET_BYTES);
  assert.equal(buffer.readUInt32LE(0), definition.GameSignature);
  assert.equal(buffer.readUInt32LE(4), definition.TelemetrySignature);
  assert.equal(buffer.readUInt16LE(8), 1);
  assert.equal(buffer.readUInt16LE(10), 0);
  assert.equal(buffer[20], 0);
  assert.equal(buffer.readBigUInt64LE(21), 1n);
  assert.equal(buffer[29], 1);
  assert.equal(buffer[30], 0);
  assert.equal(buffer[40], 1);
  assert.equal(buffer.readDoubleLE(43), 123.5);
  [90, -30, 45, 90, -30, 45, 0.3 * 9.80665, 0.2 * 9.80665, 0.5 * 9.80665]
    .forEach((value, index) => close(buffer.readFloatLE(55 + index * 4), value));
  assert.equal(buffer[91], 1);
  assert.equal(buffer.readFloatLE(92), 180);
  assert.equal(buffer.subarray(96, 352).toString('utf8').split('\0')[0], 'Comanche');
  assert.equal(buffer.readFloatLE(352), 2400);
  const next = sender.encode({});
  assert.equal(next.readBigUInt64LE(12), buffer.readBigUInt64LE(12));
  assert.equal(next.readBigUInt64LE(31), buffer.readBigUInt64LE(31));
  assert.equal(next.readBigUInt64LE(21), 2n);
  sender.resetSession();
  const restarted = sender.encode({});
  assert.equal(restarted.readBigUInt64LE(12), buffer.readBigUInt64LE(12));
  assert.notEqual(restarted.readBigUInt64LE(31), buffer.readBigUInt64LE(31));
  assert.equal(restarted.readBigUInt64LE(21), 3n);
});

test('inactive and paused packets neutralize motion, invalid values stay finite and names stay valid UTF-8', () => {
  const sender = new SimHubOutput();
  const packet = { pitch: Infinity, acc: [1, 2, 4], ang_vel: [1, 2, 3], ias: 100, rpm_left: 2500, name: '✈'.repeat(100) };
  for (const flags of [{ active: false }, { active: true, paused: true }]) {
    const buffer = sender.encode(packet, { ...flags, heaveAvailable: true });
    for (let offset = 55; offset < 91; offset += 4) assert.equal(buffer.readFloatLE(offset), 0);
    assert.equal(buffer[40], 0);
    assert.equal(buffer.readFloatLE(92), 0);
    assert.equal(buffer.readFloatLE(352), 0);
    assert(!buffer.subarray(96, 352).toString('utf8').includes('\ufffd'));
  }
  const buffer = sender.encode({ pitch: Infinity, ias: Number.MAX_VALUE }, { active: true });
  for (let offset = 55; offset < 91; offset += 4) assert(Number.isFinite(buffer.readFloatLE(offset)));
  assert.equal(buffer.readFloatLE(87), 0);
  assert.equal(buffer.readFloatLE(92), 0);
});

function runtimeFixture() {
  const runtime = new TelemetryRuntime({ outputProtocol: 'simhub', port: 26790 });
  runtime.startedAtNs = process.hrtime.bigint();
  runtime.state.process = 'running';
  runtime.state.simulator = 'connected';
  runtime.simhubRunning = true;
  const sent = [];
  runtime.udp = { send: (data, port, host) => sent.push({ data, port, host }), close() {} };
  return { runtime, sent };
}

test('runtime keeps adjusted resting heave neutral, preserves offsets and safely handles disabled/erroring channels', () => {
  const { runtime, sent } = runtimeFixture();
  const sources = { 'std.gforce': 1, 'std.on_ground': 1, 'simhub.time': 100, 'a2a.engine.rpm': 2200 };
  runtime.config.channels['acc.2'].scale = 2;
  runtime.config.channels['acc.2'].invert = true;
  runtime.config.channels['acc.2'].offset = 0.1;
  runtime.core.setConfig(runtime.config);
  runtime.processSample(sources);
  close(sent.at(-1).data.readFloatLE(87), 0.1 * 9.80665);
  assert.equal(sent.at(-1).port, 26790);
  assert.equal(sent.at(-1).host, '127.0.0.1');
  assert.equal(sent.at(-1).data[29], 1);
  assert.equal(sent.at(-1).data.readFloatLE(352), 2200);
  runtime.config.channels['acc.2'].enabled = false;
  runtime.core.setConfig(runtime.config);
  runtime.processSample(sources);
  assert.equal(sent.at(-1).data.readFloatLE(87), 0);
  runtime.config.channels['acc.2'].enabled = true;
  runtime.core.setConfig(runtime.config);
  runtime.processSample({ ...sources, 'std.gforce': NaN });
  assert.equal(sent.at(-1).data.readFloatLE(87), 0);

  runtime.config.channels['acc.2'].sourceId = 'a2a.acc.y';
  runtime.config.channels['acc.2'].inputUnit = 'mps2';
  runtime.config.channels['acc.2'].offset = 0;
  runtime.core.setConfig(runtime.config);
  runtime.processSample({ ...sources, 'a2a.acc.y': 0, 'std.pitch': 20, 'std.bank': 30 });
  close(sent.at(-1).data.readFloatLE(87), 0);
});

test('stale input, slew, disconnection and stop deactivate the feed, pause keeps session time fixed', () => {
  const { runtime, sent } = runtimeFixture();
  const values = { 'std.gforce': 2, 'simhub.time': 100, 'simhub.slew': 0 };
  runtime.processSample(values);
  const sessionId = sent.at(-1).data.readBigUInt64LE(31);
  runtime.simhubPaused = true;
  runtime.sendSimHub();
  assert.equal(sent.at(-1).data[30], 1);
  assert.equal(sent.at(-1).data.readFloatLE(87), 0);
  assert.equal(sent.at(-1).data.readDoubleLE(43), 0);
  runtime.simhubPaused = false;
  runtime.simhubLastSample.receivedAt -= 1000;
  runtime.sendSimHub();
  assert.equal(sent.at(-1).data[29], 0);
  assert.equal(sent.at(-1).data.readFloatLE(87), 0);
  runtime.processSample({ ...values, 'simhub.time': 101, 'simhub.slew': 1 });
  assert.equal(sent.at(-1).data[29], 0);
  runtime.processSample({ ...values, 'simhub.time': 102 });
  assert.equal(sent.at(-1).data[29], 1);
  assert.equal(sent.at(-1).data.readDoubleLE(43), 2);
  runtime.processSample({ ...values, 'simhub.time': 50 });
  assert.notEqual(sent.at(-1).data.readBigUInt64LE(31), sessionId);
  assert.equal(sent.at(-1).data.readDoubleLE(43), 0);
  runtime.state.simulator = 'waiting';
  runtime.sendSimHub();
  assert.equal(sent.at(-1).data[29], 0);
  runtime.state.simulator = 'connected';
  runtime.stop();
  assert.equal(sent.at(-1).data[29], 0);
  assert.equal(runtime.udp, null);
});

test('SimHub status inputs are subscribed only for SimHub, protocol switch sends a final inactive packet', () => {
  const config = buildDefaultConfig();
  const original = sourceSignature(config);
  config.outputProtocol = 'simhub';
  assert.match(sourceSignature(config), /ABSOLUTE TIME/);
  assert.match(sourceSignature(config), /IS SLEW ACTIVE/);
  assert.notEqual(sourceSignature(config), original);
  config.outputProtocol = 'flypt353';
  assert.equal(sourceSignature(config), original);
  const { runtime, sent } = runtimeFixture();
  runtime.processSample({ 'std.gforce': 1, 'simhub.time': 1 });
  runtime.reconnectNow = () => {};
  runtime.updateConfig({ outputProtocol: 'drsm', port: 4135 });
  assert.equal(sent.at(-1).data[29], 0);
  assert.equal(sent.at(-1).port, 26790);
  runtime.processSample({});
  assert.equal(JSON.parse(sent.at(-1).data.toString()).v, 2);
  assert.equal(sent.at(-1).port, 4135);
});

test('setup exports a usable definition, registers the actual process without .exe and supports custom ports', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'accusim-simhub-'));
  try {
    const result = writeDefinition({ dataDirectory: directory, port: 54321 });
    assert.equal(result.registered, false);
    const manifest = JSON.parse(fs.readFileSync(result.definitionPath, 'utf8'));
    assert.equal(manifest.DefaultUDPPort, 54321);
    const registered = writeDefinition({ dataDirectory: directory, port: 54322,
      localAppData: path.join(directory, 'Local'), executablePath: 'C:\\Bridge\\AccuSim Router.exe' });
    assert.equal(registered.registered, true);
    const linkPath = path.join(directory, 'Local', 'SimHub', 'ExternalSims', 'Registrations', `${definition.UniqueId}.simlink`);
    assert.equal(fs.readFileSync(linkPath, 'utf8').trim(), result.definitionPath);
    const updated = JSON.parse(fs.readFileSync(result.definitionPath, 'utf8'));
    assert.equal(updated.DetectionProcesses[0].ProcessName, 'AccuSim Router');
    assert.equal(updated.DefaultUDPPort, 54322);
    assert.equal(updated.GameSignature, manifest.GameSignature);
    assert.equal(updated.TelemetrySignature, manifest.TelemetrySignature);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('normal SimConnect entry point reads session state, pause events and the extra inputs', async (t) => {
  const { runtime, sent } = runtimeFixture();
  runtime.simhubRunning = false;
  const handle = new EventEmitter();
  const variables = [];
  const subscriptions = [];
  handle.addToDataDefinition = (_id, name) => variables.push(name);
  handle.subscribeToSystemEvent = (id, name) => subscriptions.push({ id, name });
  handle.requestDataOnSimObject = () => {};
  handle.close = () => {};
  let stateRequest;
  handle.requestSystemState = (id, name) => { stateRequest = { id, name }; };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === 'node-simconnect') return {
      Protocol: { KittyHawk: 1 }, SimConnectDataType: { FLOAT64: 4 },
      SimConnectPeriod: { VISUAL_FRAME: 2, SIM_FRAME: 3 },
      SimConnectConstants: { OBJECT_ID_USER: 0 },
      open: async () => ({ recvOpen: { applicationName: 'MSFS' }, handle })
    };
    return originalLoad.call(this, id, ...args);
  });
  await runtime.connect(runtime.runToken);
  assert.equal(stateRequest.name, 'Sim');
  assert(subscriptions.some((entry) => entry.name === 'Pause_EX1'));
  assert(variables.includes('ABSOLUTE TIME'));
  assert(variables.includes('IS SLEW ACTIVE'));
  handle.emit('systemState', { requestID: stateRequest.id, dataInteger: 1 });
  const values = { 'G FORCE': 1.5, 'ABSOLUTE TIME': 10, 'SIM ON GROUND': 1 };
  let index = 0;
  handle.emit('simObjectData', { requestID: 9701, data: {
    readFloat64: () => values[variables[index++]] || 0
  } });
  assert.equal(sent.at(-1).data[29], 1);
  close(sent.at(-1).data.readFloatLE(87), 0.5 * 9.80665);
  const pause = subscriptions.find((entry) => entry.name === 'Pause_EX1');
  handle.emit('event', { clientEventId: pause.id, data: 4 });
  assert.equal(sent.at(-1).data[30], 1);
  assert.equal(sent.at(-1).data.readFloatLE(87), 0);
  handle.emit('event', { clientEventId: pause.id, data: 0 });
  assert.equal(sent.at(-1).data[30], 0);
  assert.equal(sent.at(-1).data[29], 0, 'resuming must wait for a fresh physics sample');
  index = 0;
  handle.emit('simObjectData', { requestID: 9701, data: {
    readFloat64: () => values[variables[index++]] || 0
  } });
  assert.equal(sent.at(-1).data[29], 1);
  const sim = subscriptions.find((entry) => entry.name === 'Sim');
  handle.emit('event', { clientEventId: sim.id, data: 0 });
  assert.equal(sent.at(-1).data[29], 0);
  runtime.stop();
});
