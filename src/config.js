// Settings access and the two paths everything is anchored to.

const vscode = require('vscode');
const path = require('path');

// The extension's install directory (this file lives in src/): where bin/,
// media/ and skills/ are found.
const EXTENSION_ROOT = path.resolve(__dirname, '..');

function cfg() {
  return vscode.workspace.getConfiguration('claudeTmux');
}

function workspaceFolder() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || null;
}

module.exports = { EXTENSION_ROOT, cfg, workspaceFolder };
