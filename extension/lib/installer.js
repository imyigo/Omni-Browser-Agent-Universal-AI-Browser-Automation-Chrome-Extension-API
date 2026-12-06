// Helpers for one-click bridge installation across macOS, Windows, and Linux.

export function detectOS() {
  const p = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  if (p.includes('mac')) return 'mac';
  if (p.includes('win')) return 'win';
  return 'linux';
}

const PKG_SPEC = 'github:imyigo/Omni-Browser-Agent-Universal-AI-Browser-Automation-Chrome-Extension-API';

export function installCommand(extId = chrome.runtime.id) {
  return `npx -y ${PKG_SPEC} install ${extId}`;
}

export function installerFile(extId = chrome.runtime.id, os = detectOS()) {
  const cmd = installCommand(extId);
  if (os === 'win') {
    return {
      filename: 'Omni-Bridge-Setup.bat',
      mime: 'text/plain;charset=utf-8',
      content: [
        '@echo off',
        'echo Installing Omni Browser Agent bridge...',
        'where npx >nul 2>nul',
        'if errorlevel 1 (',
        '  echo Node.js 22+ is required. Opening https://nodejs.org ...',
        '  start https://nodejs.org',
        '  pause',
        '  exit /b 1',
        ')',
        `call ${cmd}`,
        'echo.',
        'echo Done! Return to Chrome — Omni connects automatically.',
        'timeout /t 4 >nul',
        '',
      ].join('\r\n'),
    };
  }
  if (os === 'mac') {
    return {
      filename: 'Omni-Bridge-Setup.command',
      mime: 'text/plain;charset=utf-8',
      content: [
        '#!/bin/bash',
        'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"',
        'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi',
        'echo "Installing Omni Browser Agent bridge..."',
        'if ! command -v npx >/dev/null 2>&1; then',
        '  echo "Node.js 22+ is required. Opening https://nodejs.org ..."',
        '  open "https://nodejs.org"',
        '  read -n 1 -s -r -p "Press any key to close..."',
        '  exit 1',
        'fi',
        cmd,
        'echo ""',
        'echo "Done! Return to Chrome — Omni connects automatically."',
        'sleep 3',
        '',
      ].join('\n'),
    };
  }
  return {
    filename: 'omni-bridge-setup.sh',
    mime: 'text/plain;charset=utf-8',
    content: [
      '#!/usr/bin/env bash',
      'set -e',
      'echo "Installing Omni Browser Agent bridge..."',
      'if ! command -v npx >/dev/null 2>&1; then',
      '  echo "Node.js 22+ is required: https://nodejs.org"',
      '  exit 1',
      'fi',
      cmd,
      'echo ""',
      'echo "Done! Return to Chrome — Omni connects automatically."',
      '',
    ].join('\n'),
  };
}

export function downloadInstaller(extId = chrome.runtime.id) {
  const file = installerFile(extId);
  const blob = new Blob([file.content], { type: file.mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return file.filename;
}
