// Entry point: builds the view provider and registers commands. The code lives in src/.

const vscode = require('vscode');
const { controlClient, transportMode } = require('./src/tmux');
const { setStateHookDir, refreshInstalledSkills } = require('./src/integrations');
const {
  AGENTS, AGENT_IDS, promptAddAgentPreset, setMirrorStore, enabledAgentsChanged, rebuildAgentRegistry,
  customAgentsChanged, invalidateWorkspacePathCache,
} = require('./src/agents');
const { TmuxAgentsView } = require('./src/view/index');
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
  const provider = new TmuxAgentsView(context);
  activeProvider = provider;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('tmuxAgents.view', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('tmuxAgents.restart', () => provider.restart()),
    vscode.commands.registerCommand('tmuxAgents.attach', () => provider.attachExisting()),
    vscode.commands.registerCommand('tmuxAgents.kill', () => provider.kill()),
    vscode.commands.registerCommand('tmuxAgents.killPick', () => provider.killPick()),
    vscode.commands.registerCommand('tmuxAgents.moveView', () => (
      vscode.commands.executeCommand('workbench.action.moveFocusedView', 'tmuxAgents.view')
    )),
    vscode.commands.registerCommand('tmuxAgents.handoff', () => provider.prepareHandoff(provider.activeAgent)),
    vscode.commands.registerCommand('tmuxAgents.focusAgent', async (agent) => {
      await vscode.commands.executeCommand('tmuxAgents.view.focus');
      if (provider.hasInstance(agent)) provider.switchAgent(agent);
    }),
    vscode.commands.registerCommand('tmuxAgents.newInstance', (agentType) => (
      typeof agentType === 'string' && AGENTS[agentType]
        ? provider.startNewSession(agentType)
        : provider.promptNewInstance()
    )),
    // From the palette (asks for the folder) or the Explorer context menu,
    // which passes the right-clicked resource.
    vscode.commands.registerCommand('tmuxAgents.newInstanceInFolder', (uri, agentType) => provider.startInFolder(uri, agentType)),
    vscode.commands.registerCommand('tmuxAgents.renameInstance', (id) => provider.renameInstance(typeof id === 'string' ? id : undefined)),
    // The status bar already says which agent wants you; clicking it should
    // take you there rather than to whatever is merely next in the roster.
    vscode.commands.registerCommand('tmuxAgents.statusBarCycle', async () => {
      if (provider.pickAttentionAgent()) return provider.gotoAttention();
      const present = provider.presentAgents();
      if (!present.length) return;
      const next = present[(present.indexOf(provider.activeAgent) + 1) % present.length];
      if (next === provider.activeAgent) vscode.commands.executeCommand('tmuxAgents.view.focus');
      else provider.switchAgent(next);
    }),
    vscode.commands.registerCommand('tmuxAgents.gotoAttention', () => provider.gotoAttention()),
    vscode.commands.registerCommand('tmuxAgents.lastAgent', () => provider.gotoLastAgent()),
    vscode.commands.registerCommand('tmuxAgents.nextAgent', () => provider.cycleAgent(1)),
    vscode.commands.registerCommand('tmuxAgents.prevAgent', () => provider.cycleAgent(-1)),
    vscode.commands.registerCommand('tmuxAgents.jumpAgent', (args) => provider.jumpToAgent(args)),
    vscode.commands.registerCommand('tmuxAgents.pickAgent', () => provider.pickAgent()),
    vscode.commands.registerCommand('tmuxAgents.showKeybindings', () => provider.showKeybindings()),
    vscode.commands.registerCommand('tmuxAgents.send', (args) => provider.sendToAgent(args)),
    vscode.commands.registerCommand('tmuxAgents.capture', (args) => provider.captureAgent(args)),
    vscode.commands.registerCommand('tmuxAgents.copyConversation', (args) => (
      provider.copyConversation(typeof args === 'string' ? args : args?.agent, typeof args === 'object' ? args : undefined)
    )),
    vscode.commands.registerCommand('tmuxAgents.openConversation', (args) => (
      provider.openConversationInEditor(typeof args === 'string' ? args : args?.agent, typeof args === 'object' ? args : undefined)
    )),
    vscode.commands.registerCommand('tmuxAgents.status', (args) => provider.agentStatus(args)),
    vscode.commands.registerCommand('tmuxAgents.waitFor', (args) => provider.waitForAgent(args)),
    vscode.commands.registerCommand('tmuxAgents.clearPromptHistory', () => provider.clearPromptHistory()),
    vscode.commands.registerCommand('tmuxAgents.explainState', () => provider.explainState()),
    vscode.commands.registerCommand('tmuxAgents.explainScreen', (args) => provider.explainScreen(args)),
    vscode.commands.registerCommand('tmuxAgents.cleanupSessions', () => provider.cleanupSessions()),
    vscode.commands.registerCommand('tmuxAgents.manageHostSessions', () => provider.manageHostSessions()),
    vscode.commands.registerCommand('tmuxAgents.restoreSessions', () => provider.restoreSessionsCommand()),
    vscode.commands.registerCommand('tmuxAgents.removeIntegrations', () => provider.removeIntegrations()),
    vscode.commands.registerCommand('tmuxAgents.manageIntegrations', () => provider.manageIntegrations()),
    vscode.commands.registerCommand('tmuxAgents.installSkill', () => provider.installSkill()),
    vscode.commands.registerCommand('tmuxAgents.initProject', () => provider.initProject()),
    vscode.commands.registerCommand('tmuxAgents.addTmuxSession', () => provider.addTmuxSession()),
    vscode.commands.registerCommand('tmuxAgents.showOtherAgents', () => provider.showOtherAgents()),
    vscode.commands.registerCommand('tmuxAgents.removeCustomAgent', () => provider.removeCustomAgent()),
    vscode.commands.registerCommand('tmuxAgents.addAgentFromPreset', () => promptAddAgentPreset()),
    vscode.commands.registerCommand('tmuxAgents.mergeWorktree', () => provider.mergeAgentWorktree()),
    vscode.commands.registerCommand('tmuxAgents.removeWorktree', () => provider.removeAgentWorktree()),
    vscode.commands.registerCommand('tmuxAgents.arbiter', () => provider.prepareArbiter()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tmuxAgents.refreshMs')) provider.startLoop();
      // The roster is fixed at activation; a hand-edited list needs a reload.
      if (e.affectsConfiguration('tmuxAgents.customAgents') && customAgentsChanged()) {
        provider.offerReload('The TmuxAgents custom agent list changed.');
      }
      if (e.affectsConfiguration('tmuxAgents.enabledAgents') && enabledAgentsChanged()) {
        provider.offerReload('The TmuxAgents enabled agents list changed.');
      }
      if (e.affectsConfiguration('tmuxAgents.remoteControl')) {
        // Restarting would start a new conversation, so running sessions are left alone.
        vscode.window.showInformationMessage(
          'TmuxAgents: Remote Control at launch applies to sessions started or resumed from now on. Running sessions are not restarted.'
        );
      }
      if (e.affectsConfiguration('tmuxAgents.ideAutoConnect')) {
        provider.stopIdeLoop();
        if (provider.view) provider.startIdeLoop();
      }
      if (e.affectsConfiguration('tmuxAgents.transport')) {
        if (!['auto', 'control'].includes(transportMode())) controlClient.destroy(false);
        provider.ensureEventSources();
      }
      if (e.affectsConfiguration('tmuxAgents.tabSubtitles')) provider.postAgents();
      if (e.affectsConfiguration('tmuxAgents.otherWorkspaces')) provider.pollOtherAgents();
      if (e.affectsConfiguration('tmuxAgents')) {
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
      provider.handoff = null;
      provider.postAgents();
      provider.pollPresence(true);
      provider.tick(true);
    }),
  );
  // Optional and self-contained: does nothing without ~/.config/agent-bus/config.json.
  try { registerAgentBus(context, provider); } catch (error) { console.error('TmuxAgents: agent-bus disabled:', error); }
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
