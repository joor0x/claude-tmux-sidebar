// Entry point: builds the view provider and registers commands. The code lives in src/.

const vscode = require('vscode');
const { controlClient, transportMode } = require('./src/tmux');
const { setStateHookDir, refreshInstalledSkills } = require('./src/integrations');
const {
  AGENTS, AGENT_IDS, promptAddAgentPreset, setMirrorStore, enabledAgentsChanged, rebuildAgentRegistry,
  customAgentsChanged, invalidateWorkspacePathCache,
} = require('./src/agents');
const { ClaudeTmuxView } = require('./src/view/index');
const { registerAgentBus } = require('./src/agentBus');

// ---- activation ------------------------------------------------------------

let activeProvider = null;

function activate(context) {
  try { setStateHookDir(context.globalStorageUri?.fsPath); } catch { setStateHookDir(null); }
  refreshInstalledSkills();
  setMirrorStore(context.workspaceState);
  invalidateWorkspacePathCache();
  // The enabled built-ins and free-mode agents join the runtime registry BEFORE
  // anything reads the roster, so every per-agent structure (state, queues,
  // tabs, subscriptions) is built for the final roster exactly once.
  rebuildAgentRegistry();
  const provider = new ClaudeTmuxView(context);
  activeProvider = provider;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('claudeTmux.view', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('claudeTmux.restart', () => provider.restart()),
    vscode.commands.registerCommand('claudeTmux.attach', () => provider.attachExisting()),
    vscode.commands.registerCommand('claudeTmux.kill', () => provider.kill()),
    vscode.commands.registerCommand('claudeTmux.killPick', () => provider.killPick()),
    vscode.commands.registerCommand('claudeTmux.moveView', () => (
      vscode.commands.executeCommand('workbench.action.moveFocusedView', 'claudeTmux.view')
    )),
    vscode.commands.registerCommand('claudeTmux.handoff', () => provider.prepareHandoff(provider.activeAgent)),
    vscode.commands.registerCommand('claudeTmux.focusAgent', async (agent) => {
      await vscode.commands.executeCommand('claudeTmux.view.focus');
      if (provider.hasInstance(agent)) provider.switchAgent(agent);
    }),
    vscode.commands.registerCommand('claudeTmux.newInstance', (agentType) => (
      typeof agentType === 'string' && AGENTS[agentType]
        ? provider.startNewSession(agentType)
        : provider.promptNewInstance()
    )),
    // From the palette (asks for the folder) or the Explorer context menu,
    // which passes the right-clicked resource.
    vscode.commands.registerCommand('claudeTmux.newInstanceInFolder', (uri, agentType) => provider.startInFolder(uri, agentType)),
    vscode.commands.registerCommand('claudeTmux.renameInstance', (id) => provider.renameInstance(typeof id === 'string' ? id : undefined)),
    // The status bar already says which agent wants you; clicking it should
    // take you there rather than to whatever is merely next in the roster.
    vscode.commands.registerCommand('claudeTmux.statusBarCycle', async () => {
      if (provider.pickAttentionAgent()) return provider.gotoAttention();
      const present = provider.presentAgents();
      if (!present.length) return;
      const next = present[(present.indexOf(provider.activeAgent) + 1) % present.length];
      if (next === provider.activeAgent) vscode.commands.executeCommand('claudeTmux.view.focus');
      else provider.switchAgent(next);
    }),
    vscode.commands.registerCommand('claudeTmux.gotoAttention', () => provider.gotoAttention()),
    vscode.commands.registerCommand('claudeTmux.lastAgent', () => provider.gotoLastAgent()),
    vscode.commands.registerCommand('claudeTmux.nextAgent', () => provider.cycleAgent(1)),
    vscode.commands.registerCommand('claudeTmux.prevAgent', () => provider.cycleAgent(-1)),
    vscode.commands.registerCommand('claudeTmux.jumpAgent', (args) => provider.jumpToAgent(args)),
    vscode.commands.registerCommand('claudeTmux.pickAgent', () => provider.pickAgent()),
    vscode.commands.registerCommand('claudeTmux.showKeybindings', () => provider.showKeybindings()),
    vscode.commands.registerCommand('claudeTmux.send', (args) => provider.sendToAgent(args)),
    vscode.commands.registerCommand('claudeTmux.capture', (args) => provider.captureAgent(args)),
    vscode.commands.registerCommand('claudeTmux.copyConversation', (args) => (
      provider.copyConversation(typeof args === 'string' ? args : args?.agent, typeof args === 'object' ? args : undefined)
    )),
    vscode.commands.registerCommand('claudeTmux.openConversation', (args) => (
      provider.openConversationInEditor(typeof args === 'string' ? args : args?.agent, typeof args === 'object' ? args : undefined)
    )),
    vscode.commands.registerCommand('claudeTmux.status', (args) => provider.agentStatus(args)),
    vscode.commands.registerCommand('claudeTmux.waitFor', (args) => provider.waitForAgent(args)),
    vscode.commands.registerCommand('claudeTmux.clearPromptHistory', () => provider.clearPromptHistory()),
    vscode.commands.registerCommand('claudeTmux.explainState', () => provider.explainState()),
    vscode.commands.registerCommand('claudeTmux.explainScreen', (args) => provider.explainScreen(args)),
    vscode.commands.registerCommand('claudeTmux.cleanupSessions', () => provider.cleanupSessions()),
    vscode.commands.registerCommand('claudeTmux.manageHostSessions', () => provider.manageHostSessions()),
    vscode.commands.registerCommand('claudeTmux.restoreSessions', () => provider.restoreSessionsCommand()),
    vscode.commands.registerCommand('claudeTmux.removeIntegrations', () => provider.removeIntegrations()),
    vscode.commands.registerCommand('claudeTmux.manageIntegrations', () => provider.manageIntegrations()),
    vscode.commands.registerCommand('claudeTmux.installSkill', () => provider.installSkill()),
    vscode.commands.registerCommand('claudeTmux.initProject', () => provider.initProject()),
    vscode.commands.registerCommand('claudeTmux.addTmuxSession', () => provider.addTmuxSession()),
    vscode.commands.registerCommand('claudeTmux.showOtherAgents', () => provider.showOtherAgents()),
    vscode.commands.registerCommand('claudeTmux.removeCustomAgent', () => provider.removeCustomAgent()),
    vscode.commands.registerCommand('claudeTmux.addAgentFromPreset', () => promptAddAgentPreset()),
    vscode.commands.registerCommand('claudeTmux.mergeWorktree', () => provider.mergeAgentWorktree()),
    vscode.commands.registerCommand('claudeTmux.removeWorktree', () => provider.removeAgentWorktree()),
    vscode.commands.registerCommand('claudeTmux.arbiter', () => provider.prepareArbiter()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeTmux.refreshMs')) provider.startLoop();
      // The roster is fixed at activation; a hand-edited list needs a reload.
      if (e.affectsConfiguration('claudeTmux.customAgents') && customAgentsChanged()) {
        provider.offerReload('The AgentMux custom agent list changed.');
      }
      if (e.affectsConfiguration('claudeTmux.enabledAgents') && enabledAgentsChanged()) {
        provider.offerReload('The AgentMux enabled agents list changed.');
      }
      if (e.affectsConfiguration('claudeTmux.remoteControl')) {
        // Restarting would start a new conversation, so running sessions are left alone.
        vscode.window.showInformationMessage(
          'AgentMux: Remote Control at launch applies to sessions started or resumed from now on. Running sessions are not restarted.'
        );
      }
      if (e.affectsConfiguration('claudeTmux.ideAutoConnect')) {
        provider.stopIdeLoop();
        if (provider.view) provider.startIdeLoop();
      }
      if (e.affectsConfiguration('claudeTmux.transport')) {
        if (!['auto', 'control'].includes(transportMode())) controlClient.destroy(false);
        provider.ensureEventSources();
      }
      if (e.affectsConfiguration('claudeTmux.tabSubtitles')) provider.postAgents();
      if (e.affectsConfiguration('claudeTmux.otherWorkspaces')) provider.pollOtherAgents();
      if (e.affectsConfiguration('claudeTmux')) {
        provider.invalidateSessionCache();
        for (const state of Object.values(provider.agentState)) state.lastFrame = null;
        provider.tick(true);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      invalidateWorkspacePathCache();
      if (provider.handoff && provider.view) {
        provider.view.webview.postMessage({ type: 'handoffCancelled' });
      }
      provider.resetInputQueues();
      provider.initInstances();
      provider.activeAgent = AGENT_IDS[0] || 'claude';
      provider.writerAgent = null;
      provider.handoff = null;
      provider.context.workspaceState.update('claudeTmux.pairWriter', undefined);
      provider.postAgents();
      provider.pollPresence(true);
      provider.tick(true);
    }),
  );
  // Optional and self-contained: does nothing without ~/.config/agent-bus/config.json.
  try { registerAgentBus(context, provider); } catch (error) { console.error('AgentMux: agent-bus disabled:', error); }
}

function deactivate() {
  controlClient.destroy(false);
  if (activeProvider) {
    activeProvider.pipeTap.disarm();
    activeProvider.stopIdeLoop();
    activeProvider.closeIpcServer();
  }
}

module.exports = { activate, deactivate };
