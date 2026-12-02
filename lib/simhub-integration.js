'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { definition } = require('./simhub-output');

function writeDefinition({ dataDirectory, port = definition.DefaultUDPPort,
  localAppData = '', executablePath = '' }) {
  const directory = path.join(dataDirectory, 'simhub');
  const definitionPath = path.join(directory, 'AccuSim-Telemetry-Bridge.simdef');
  const manifest = JSON.parse(JSON.stringify(definition));
  manifest.DefaultUDPPort = port;
  if (executablePath) {
    manifest.DetectionProcesses = [{
      ProcessName: path.win32.basename(executablePath).replace(/\.exe$/i, ''),
      FileChecks: []
    }];
  }
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(`${definitionPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(`${definitionPath}.tmp`, definitionPath);
  if (localAppData) {
    const registrations = path.join(localAppData, 'SimHub', 'ExternalSims', 'Registrations');
    fs.mkdirSync(registrations, { recursive: true });
    const linkPath = path.join(registrations, `${manifest.UniqueId}.simlink`);
    fs.writeFileSync(`${linkPath}.tmp`, `${definitionPath}\n`, 'utf8');
    fs.renameSync(`${linkPath}.tmp`, linkPath);
  }
  return { definitionPath, registered: Boolean(localAppData) };
}

module.exports = { writeDefinition };
