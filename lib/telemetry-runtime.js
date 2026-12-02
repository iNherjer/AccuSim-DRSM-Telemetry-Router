'use strict';

const dgram = require('node:dgram');
const { encodeOutput } = require('./output-protocol');
const { SimHubOutput } = require('./simhub-output');
const { EventEmitter } = require('node:events');
const { OUTPUTS } = require('./catalog');
const { CsvRecorder } = require('./csv-recorder');
const { translate } = require('./i18n');
const { RouterCore, allSources, normalizeConfig, requiredSources } = require('./router-core');

const APP_NAME = 'AccuSim-DRSM-Telemetry-Router';
const DEF_ID = 9701;
const REQ_ID = 9701;
const SIMHUB_PAUSE_EVENT = 9702;
const SIMHUB_SIM_EVENT = 9703;
const SIMHUB_SIM_STATE = 9704;
const SIMHUB_STALE_MS = 250;

function telemetrySources(config) {
  const sources = requiredSources(config);
  if (config.outputProtocol === 'simhub') {
    sources.push(
      { id: 'simhub.time', simVar: 'ABSOLUTE TIME', simConnectUnit: 'seconds' },
      { id: 'simhub.slew', simVar: 'IS SLEW ACTIVE', simConnectUnit: 'Bool' }
    );
  }
  return sources;
}

function readAllFloat64(recv, count, language = 'de') {
  const read = typeof recv.data.readFloat64 === 'function'
    ? () => recv.data.readFloat64()
    : (typeof recv.data.readDouble === 'function' ? () => recv.data.readDouble() : null);
  if (!read) throw new Error(translate(language, 'runtime.floatError'));
  const values = [];
  for (let index = 0; index < count; index += 1) values.push(read());
  return values;
}

function sourceSignature(config) {
  return telemetrySources(config)
    .filter((entry) => !Object.prototype.hasOwnProperty.call(entry, 'virtualValue'))
    .map((entry) => `${entry.id}|${entry.simVar}|${entry.simConnectUnit}`)
    .join('\n');
}

class TelemetryRuntime extends EventEmitter {
  constructor(config, { recordingDirectory = '' } = {}) {
    super();
    this.config = normalizeConfig(config);
    this.core = new RouterCore(this.config);
    this.udp = null;
    this.handle = null;
    this.reconnectTimer = null;
    this.reportTimer = null;
    this.runToken = 0;
    this.startedAtNs = null;
    this.lastRateAt = 0;
    this.lastRateSamples = 0;
    this.lastTelemetryEmitAt = 0;
    this.simhub = new SimHubOutput();
    this.simhubTimer = null;
    this.simhubPaused = false;
    this.simhubRunning = false;
    this.simhubLastSample = null;
    this.simhubTimeOrigin = null;
    this.simhubLastTime = null;
    this.recorder = recordingDirectory ? new CsvRecorder({ outputDirectory: recordingDirectory }) : null;
    this.state = {
      process: 'stopped',
      simulator: 'waiting',
      udp: 'waiting',
      sampleHz: 0,
      samples: 0,
      packets: 0,
      detailKey: 'runtime.bridgeNotStarted',
      detailArgs: {},
      detail: '',
      lastErrorKey: '',
      lastErrorArgs: {},
      lastError: '',
      sourceValues: {},
      outputValues: {},
      channelErrors: {},
      diagnostics: {},
      recording: this.recorder?.publicState() || { active: false, path: '', rows: 0, error: '' },
      packetPreview: null
    };
  }

  publicState() {
    const detail = this.state.detailKey
      ? translate(this.config.language, this.state.detailKey, this.state.detailArgs)
      : this.state.detail;
    const lastError = this.state.lastErrorKey
      ? translate(this.config.language, this.state.lastErrorKey, this.state.lastErrorArgs)
      : this.state.lastError;
    return {
      ...this.state,
      detail,
      lastError,
      sourceValues: { ...this.state.sourceValues },
      outputValues: { ...this.state.outputValues },
      channelErrors: { ...this.state.channelErrors },
      diagnostics: JSON.parse(JSON.stringify(this.state.diagnostics || {})),
      recording: { ...(this.state.recording || {}) },
      packetPreview: typeof this.state.packetPreview === 'string'
        ? this.state.packetPreview
        : (this.state.packetPreview ? { ...this.state.packetPreview } : null)
    };
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.publicState());
  }

  detailPatch(key, args = {}) {
    return { detailKey: key, detailArgs: args, detail: '' };
  }

  errorPatch(key, args = {}) {
    return { lastErrorKey: key, lastErrorArgs: args, lastError: '' };
  }

  clearErrorPatch() {
    return { lastErrorKey: '', lastErrorArgs: {}, lastError: '' };
  }

  updateConfig(config) {
    const next = normalizeConfig(config);
    const mustReconnect = sourceSignature(next) !== sourceSignature(this.config) || next.period !== this.config.period;
    if (this.config.outputProtocol === 'simhub' && (next.outputProtocol !== 'simhub' ||
      next.host !== this.config.host || next.port !== this.config.port)) {
      this.sendSimHub(false);
    }
    this.config = next;
    this.core.setConfig(next);
    this.simhubLastSample = null;
    this.simhub.discontinuities += 1;
    this.updateSimHubTimer();
    if (mustReconnect && this.state.process === 'running') this.reconnectNow();
    return this.config;
  }

  start() {
    if (this.state.process === 'running') return { ok: true, alreadyRunning: true };
    this.runToken += 1;
    this.startedAtNs = process.hrtime.bigint();
    this.lastRateAt = Date.now();
    this.lastRateSamples = 0;
    this.lastTelemetryEmitAt = 0;
    this.simhub.resetSession();
    this.simhubLastSample = null;
    this.simhubTimeOrigin = null;
    this.simhubLastTime = null;
    this.simhubPaused = false;
    this.simhubRunning = false;
    this.core.setConfig(this.config);
    this.udp = dgram.createSocket('udp4');
    this.udp.on('error', (error) => {
      this.setState({ udp: 'error', ...this.errorPatch('runtime.udpError', { error: error.message }) });
    });
    this.setState({
      process: 'running',
      simulator: 'connecting',
      udp: 'active',
      sampleHz: 0,
      samples: 0,
      packets: 0,
      ...this.detailPatch('runtime.bridgeStarting'),
      ...this.clearErrorPatch(),
      sourceValues: {},
      outputValues: {},
      channelErrors: {},
      diagnostics: {},
      packetPreview: null
    });
    this.reportTimer = setInterval(() => this.reportRate(), 1000);
    this.updateSimHubTimer();
    this.connect(this.runToken);
    return { ok: true };
  }

  startRecording() {
    if (!this.recorder) return { ok: false, message: translate(this.config.language, 'runtime.csvNotConfigured') };
    try {
      const recording = this.recorder.start({ sources: allSources(this.config), outputs: OUTPUTS });
      this.setState({ recording });
      return { ok: true, recording };
    } catch (error) {
      const recording = { active: false, path: '', rows: 0, error: error.message };
      this.setState({ recording });
      return { ok: false, message: error.message, recording };
    }
  }

  async stopRecording() {
    if (!this.recorder) return { ok: false, message: translate(this.config.language, 'runtime.csvNotConfigured') };
    const recording = await this.recorder.stop();
    this.setState({ recording });
    return { ok: true, recording };
  }

  stop() {
    if (this.state.process === 'stopped') return { ok: true, alreadyStopped: true };
    this.sendSimHub(false);
    if (this.simhubTimer) clearInterval(this.simhubTimer);
    this.simhubTimer = null;
    this.runToken += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.reconnectTimer = null;
    this.reportTimer = null;
    const handle = this.handle;
    this.handle = null;
    try { handle?.close(); } catch (_) {}
    try { this.udp?.close(); } catch (_) {}
    this.udp = null;
    if (this.recorder?.publicState().active) void this.stopRecording();
    this.setState({
      process: 'stopped',
      simulator: 'waiting',
      udp: 'waiting',
      sampleHz: 0,
      ...this.detailPatch('runtime.bridgeStopped')
    });
    return { ok: true };
  }

  reconnectNow() {
    if (this.state.process !== 'running') return;
    this.runToken += 1;
    const token = this.runToken;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const handle = this.handle;
    this.handle = null;
    this.simhubLastSample = null;
    this.simhubRunning = false;
    this.simhub.resetSession();
    this.simhubTimeOrigin = null;
    this.simhubLastTime = null;
    try { handle?.close(); } catch (_) {}
    this.setState({ simulator: 'connecting', ...this.detailPatch('runtime.reloading') });
    this.connect(token);
  }

  scheduleReconnect(token, detailKey = 'runtime.retry', detailArgs = {}) {
    if (token !== this.runToken || this.state.process !== 'running' || this.reconnectTimer) return;
    this.setState({ simulator: 'waiting', ...this.detailPatch(detailKey, detailArgs) });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(token);
    }, 3000);
  }

  async connect(token) {
    if (token !== this.runToken || this.state.process !== 'running') return;
    this.setState({ simulator: 'connecting', ...this.detailPatch('runtime.connecting') });
    let simconnect;
    try {
      simconnect = require('node-simconnect');
    } catch (error) {
      this.setState({ simulator: 'error', ...this.errorPatch('runtime.simModuleMissing', { error: error.message }) });
      return;
    }

    try {
      const { recvOpen, handle } = await simconnect.open(APP_NAME, simconnect.Protocol.KittyHawk);
      if (token !== this.runToken || this.state.process !== 'running') {
        try { handle.close(); } catch (_) {}
        return;
      }
      this.handle = handle;
      if (this.config.outputProtocol === 'simhub') {
        this.simhub.resetSession();
        this.simhubTimeOrigin = null;
        this.simhubLastTime = null;
        this.simhubLastSample = null;
        this.simhubRunning = false;
        this.simhubPaused = false;
      }
      const sources = telemetrySources(this.config);
      const readableSources = sources.filter((entry) => !Object.prototype.hasOwnProperty.call(entry, 'virtualValue'));
      for (const entry of readableSources) {
        handle.addToDataDefinition(
          DEF_ID,
          entry.simVar,
          entry.simConnectUnit || 'number',
          simconnect.SimConnectDataType.FLOAT64
        );
      }

      if (this.config.outputProtocol === 'simhub') {
        handle.on('event', (recv) => {
          if (token !== this.runToken) return;
          if (recv.clientEventId === SIMHUB_PAUSE_EVENT) {
            if (this.simhubPaused && recv.data === 0) {
              this.simhubLastSample = null;
              this.simhub.discontinuities += 1;
            }
            this.simhubPaused = recv.data !== 0;
          }
          if (recv.clientEventId === SIMHUB_SIM_EVENT) {
            this.simhubLastSample = null;
            this.simhubRunning = recv.data === 1;
          }
          this.sendSimHub();
        });
        handle.on('systemState', (recv) => {
          if (token === this.runToken && recv.requestID === SIMHUB_SIM_STATE) {
            this.simhubRunning = recv.dataInteger === 1;
          }
        });
        handle.subscribeToSystemEvent(SIMHUB_PAUSE_EVENT, 'Pause_EX1');
        handle.subscribeToSystemEvent(SIMHUB_SIM_EVENT, 'Sim');
        handle.requestSystemState(SIMHUB_SIM_STATE, 'Sim');
      }

      handle.on('simObjectData', (recv) => {
        if (token !== this.runToken || recv.requestID !== REQ_ID) return;
        try {
          const values = readAllFloat64(recv, readableSources.length, this.config.language);
          const sourceValues = {};
          readableSources.forEach((entry, index) => { sourceValues[entry.id] = values[index]; });
          for (const entry of sources) {
            if (Object.prototype.hasOwnProperty.call(entry, 'virtualValue')) sourceValues[entry.id] = entry.virtualValue;
          }
          this.processSample(sourceValues);
        } catch (error) {
          this.setState(this.errorPatch('runtime.sampleError', { error: error.message }));
        }
      });
      handle.on('exception', (recv) => {
        this.setState(this.errorPatch('runtime.simException', {
          error: recv.exceptionName || recv.exception || 'unknown'
        }));
      });
      handle.on('quit', () => {
        if (this.handle === handle) this.handle = null;
        this.scheduleReconnect(token, 'runtime.msfsQuit');
      });
      handle.on('close', () => {
        if (this.handle === handle) this.handle = null;
        this.scheduleReconnect(token, 'runtime.simDisconnected');
      });
      handle.on('error', (error) => {
        this.setState(this.errorPatch('runtime.simException', { error: error.message }));
      });
      if (readableSources.length > 0) {
        handle.requestDataOnSimObject(
          REQ_ID,
          DEF_ID,
          simconnect.SimConnectConstants.OBJECT_ID_USER,
          this.config.period === 'sim' ? simconnect.SimConnectPeriod.SIM_FRAME : simconnect.SimConnectPeriod.VISUAL_FRAME,
          0,
          0,
          0,
          0
        );
      }
      this.setState({
        simulator: 'connected',
        ...(readableSources.length > 0
          ? this.detailPatch('runtime.connectedSources', {
              app: recvOpen.applicationName || 'Microsoft Flight Simulator',
              count: readableSources.length
            })
          : this.detailPatch('runtime.connectedNoSources')),
        ...this.clearErrorPatch()
      });
    } catch (error) {
      this.scheduleReconnect(token, 'runtime.unreachable', { error: error?.message || error });
    }
  }

  processSample(sourceValues) {
    const nowSeconds = Number(process.hrtime.bigint() - this.startedAtNs) / 1e9;
    const mapped = this.core.update(sourceValues, nowSeconds);
    if (this.config.outputProtocol === 'simhub') {
      const time = sourceValues['simhub.time'];
      if (Number.isFinite(time)) {
        if (this.simhubLastTime !== null && time < this.simhubLastTime) {
          this.simhub.resetSession();
          this.simhubTimeOrigin = time;
        }
        this.simhubTimeOrigin ??= time;
        this.simhubLastTime = time;
      }
      if (mapped.diagnostics.timing?.gapDetected) this.simhub.discontinuities += 1;
      this.simhubLastSample = { mapped, sourceValues, receivedAt: Date.now() };
      this.sendSimHub();
    } else {
      this.sendOutput(mapped.packet);
    }
    this.state.samples += 1;
    this.state.sourceValues = sourceValues;
    this.state.outputValues = mapped.outputValues;
    this.state.channelErrors = mapped.errors;
    this.state.diagnostics = mapped.diagnostics;
    this.recorder?.write({ sourceValues, mapped });
    this.state.recording = this.recorder?.publicState() || this.state.recording;
    const now = Date.now();
    if (now - this.lastTelemetryEmitAt >= 100) {
      this.lastTelemetryEmitAt = now;
      this.emit('state', this.publicState());
    }
  }

  updateSimHubTimer() {
    if (this.simhubTimer) clearInterval(this.simhubTimer);
    this.simhubTimer = null;
    if (this.state.process !== 'running' || this.config.outputProtocol !== 'simhub') return;
    this.simhubTimer = setInterval(() => {
      if (!this.simhubLastSample || Date.now() - this.simhubLastSample.receivedAt > SIMHUB_STALE_MS) {
        this.sendSimHub();
      }
    }, 100);
    this.simhubTimer.unref?.();
  }

  sendSimHub(allowActive = true) {
    if (this.config.outputProtocol !== 'simhub' || !this.udp) return;
    const sample = this.simhubLastSample;
    const fresh = sample && Date.now() - sample.receivedAt <= SIMHUB_STALE_MS;
    const active = Boolean(allowActive && this.simhubRunning && fresh &&
      this.state.simulator === 'connected' && Number.isFinite(sample.sourceValues['simhub.time']) &&
      !sample.sourceValues['simhub.slew']);
    const mapped = sample?.mapped;
    const vertical = this.config.channels['acc.2'];
    // Remove only the DRSM resting-load term. All tuned dynamic cues and
    // offsets survive. A2A's explicitly added vertical gravity is available
    // in the diagnostics; standard G FORCE carries one scaled/inverted G.
    const heaveReferenceG = vertical.sourceId === 'std.gforce'
      ? vertical.scale * (vertical.invert ? -1 : 1)
      : (mapped?.diagnostics.gravity?.vectorG?.[2] || 0);
    this.sendOutput(mapped?.packet || { name: this.config.name }, {
      simhub: this.simhub,
      active,
      paused: this.simhubPaused,
      onGround: sample?.sourceValues['std.on_ground'] === 1,
      heaveAvailable: Number.isFinite(mapped?.outputValues['acc.2']),
      heaveReferenceG,
      sessionTime: (this.simhubLastTime ?? 0) - (this.simhubTimeOrigin ?? 0)
    });
  }

  sendOutput(packet, context) {
    const payload = encodeOutput(packet, this.config.outputProtocol, context);
    this.udp?.send(payload, this.config.port, this.config.host, (error) => {
      if (error) this.setState(this.errorPatch('runtime.udpSendError', { error: error.message }));
    });
    this.state.packets += 1;
    this.state.packetPreview = this.config.outputProtocol === 'flypt353'
      ? payload.toString('utf8') : packet;
    if (this.config.outputProtocol === 'simhub') {
      this.state.packetPreview = {
        protocol: 'SimHub External Sim v1', bytes: payload.length,
        sessionRunning: Boolean(payload[29]), paused: Boolean(payload[30]),
        yawDegrees: payload.readFloatLE(55), pitchDegrees: payload.readFloatLE(59),
        rollDegrees: payload.readFloatLE(63), yawRateDegps: payload.readFloatLE(67),
        pitchRateDegps: payload.readFloatLE(71), rollRateDegps: payload.readFloatLE(75),
        surgeMps2: payload.readFloatLE(79), swayMps2: payload.readFloatLE(83),
        heaveMps2: payload.readFloatLE(87), onGround: Boolean(payload[91]),
        speedKmh: payload.readFloatLE(92), engineRpm: payload.readFloatLE(352)
      };
    }
  }

  reportRate() {
    if (this.state.process !== 'running') return;
    const now = Date.now();
    const elapsed = Math.max(1, now - this.lastRateAt);
    const sampleHz = (this.state.samples - this.lastRateSamples) * 1000 / elapsed;
    this.lastRateAt = now;
    this.lastRateSamples = this.state.samples;
    this.setState({ sampleHz });
  }
}

module.exports = { TelemetryRuntime, readAllFloat64, sourceSignature };
