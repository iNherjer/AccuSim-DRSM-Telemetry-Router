'use strict';

const { randomBytes } = require('node:crypto');
const definition = require('./simhub-definition.json');

const HEADER_BYTES = 55;
const PACKET_BYTES = 356;
const RAD_TO_DEG = 180 / Math.PI;
const G_MPS2 = 9.80665;

function newSessionId() {
  return randomBytes(8).readBigUInt64LE() || 1n;
}

// SimHub External Sim protocol v1, packed little endian. Field order, stable
// field IDs and wire types were checked against the SimHub SDK. See README.
class SimHubOutput {
  constructor() {
    this.emitterId = newSessionId();
    this.counter = 0n;
    this.resetSession();
  }

  resetSession() {
    this.sessionId = newSessionId();
    this.discontinuities = 0;
  }

  encode(packet, { active = false, paused = false, onGround = false,
    heaveAvailable = false, heaveReferenceG = 0, sessionTime = 0 } = {}) {
    const buffer = Buffer.alloc(PACKET_BYTES);
    buffer.writeUInt32LE(definition.GameSignature, 0);
    buffer.writeUInt32LE(definition.TelemetrySignature, 4);
    buffer.writeUInt16LE(1, 8);
    buffer.writeUInt16LE(0, 10);
    buffer.writeBigUInt64LE(this.emitterId, 12);
    // PacketId at byte 20 is zero.
    buffer.writeBigUInt64LE(++this.counter, 21);
    buffer.writeUInt8(active ? 1 : 0, 29);
    buffer.writeUInt8(paused ? 1 : 0, 30);
    buffer.writeBigUInt64LE(this.sessionId, 31);
    // Replay, AI and spectator flags remain zero.
    buffer.writeUInt8(active && !paused ? 1 : 0, 40);
    buffer.writeDoubleLE(Number.isFinite(sessionTime) ? Math.max(0, sessionTime) : 0, 43);
    buffer.writeUInt32LE(this.discontinuities >>> 0, 51);

    const n = (value) => Number.isFinite(value) ? value : 0;
    const acceleration = packet.acc || [];
    const rates = packet.ang_vel || [];
    const moving = active && !paused;
    const values = [
      -n(packet.yaw) * RAD_TO_DEG,
      -n(packet.pitch) * RAD_TO_DEG,
      n(packet.roll) * RAD_TO_DEG,
      n(rates[2]) * RAD_TO_DEG,
      -n(rates[0]) * RAD_TO_DEG,
      n(rates[1]) * RAD_TO_DEG,
      n(acceleration[1]) * G_MPS2,
      n(acceleration[0]) * G_MPS2,
      heaveAvailable ? (n(acceleration[2]) - heaveReferenceG) * G_MPS2 : 0
    ];
    values.forEach((value, index) => {
      buffer.writeFloatLE(moving ? n(Math.fround(value)) : 0, HEADER_BYTES + index * 4);
    });
    buffer.writeUInt8(onGround ? 1 : 0, 91);
    buffer.writeFloatLE(moving ? n(Math.fround(n(packet.ias) * 3.6)) : 0, 92);
    // Fixed-size UTF-8 string, NUL terminated. Never cut a multi-byte character.
    let name = '';
    for (const character of String(packet.name || '')) {
      if (Buffer.byteLength(name + character, 'utf8') > 255) break;
      name += character;
    }
    buffer.write(name, 96, 255, 'utf8');
    buffer.writeFloatLE(moving ? n(Math.fround(n(packet.rpm_left))) : 0, 352);
    return buffer;
  }
}

module.exports = { SimHubOutput, definition, HEADER_BYTES, PACKET_BYTES };
