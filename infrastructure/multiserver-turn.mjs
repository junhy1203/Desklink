import {isIPv4} from 'node:net';
import path from 'node:path';
import {existsSync} from 'node:fs';
import {command,ManagedProcess} from './processes.mjs';

export function validateDesklinkTurn(settings, secret) {
  if (settings == null) return;
  if (typeof settings !== 'object' || !isIPv4(settings.bind) || !isIPv4(settings.publicIP) ||
      !/^[A-Za-z0-9+/_-]{32,128}={0,2}$/.test(secret || '')) {
    throw new Error('Desklink TURN requires an IPv4 bind, an IPv4 public address and a protected shared secret');
  }
}

export function desklinkTurnEnvironment(settings, secret) {
  if (settings == null) return {};
  return {
    DESKLINK_TURN_SECRET: secret,
    DESKLINK_TURN_URLS: `turn:${settings.publicIP}:3478?transport=udp,turn:${settings.publicIP}:3478?transport=tcp`,
  };
}

export async function prepareDesklinkTurn(release, settings, secret, logDir) {
  validateDesklinkTurn(settings, secret);
  const executable = path.join(release, 'server', 'desklink-turn.exe');
  if (settings && !existsSync(executable)) throw new Error('Desklink TURN executable is missing');
  await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(release, 'scripts', 'desklink-turn-firewall.ps1'), '-Executable', executable,
    ...(settings ? ['-Bind', settings.bind] : ['-Disable'])], {timeout: 20000});
  if (!settings) return;
  return new ManagedProcess('desklink-turn', executable, ['-bind', settings.bind, '-public-ip', settings.publicIP, '-realm', settings.publicIP], {
    cwd: release, env: {DESKLINK_TURN_SECRET: secret}, logDir, redact: [secret], stdinShutdown: false,
  });
}
