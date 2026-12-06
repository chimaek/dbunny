import * as vscode from 'vscode';
import { ConnectionTreeProvider } from './views/connectionTreeView';
import { QueryHistoryProvider } from './views/queryHistoryView';
import { SavedQueriesProvider } from './views/savedQueriesView';
import { ConnectionManager } from './managers/connectionManager';
import { I18n } from './utils/i18n';
import { registerCommands } from './commands';
import { registerCompletionProvider } from './providers/completionProvider';

let connectionManagerInstance: ConnectionManager | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    console.log('DBunny extension is now active!');

    // Initialize i18n
    const i18n = I18n.getInstance(context);
    await i18n.initialize();

    // Initialize connection manager
    const connectionManager = new ConnectionManager(context);
    await connectionManager.ready;
    connectionManagerInstance = connectionManager;

    // Register tree view providers
    const connectionTreeProvider = new ConnectionTreeProvider(connectionManager, i18n);
    const queryHistoryProvider = new QueryHistoryProvider(context, i18n);
    const savedQueriesProvider = new SavedQueriesProvider(context, i18n);

    // Explorer 트리뷰 — createTreeView로 선택 이벤트 활용
    const explorerTreeView = vscode.window.createTreeView('dbunny.explorer', {
        treeDataProvider: connectionTreeProvider,
    });

    // 트리뷰에서 데이터베이스/테이블 노드 선택 시 selectedDatabase 자동 갱신
    explorerTreeView.onDidChangeSelection(e => {
        const item = e.selection[0];
        if (item?.databaseName) {
            connectionManager.setSelectedDatabase(item.databaseName);
        }
    });

    context.subscriptions.push(
        explorerTreeView,
        vscode.window.registerTreeDataProvider('dbunny.savedQueries', savedQueriesProvider),
        vscode.window.registerTreeDataProvider('dbunny.queries', queryHistoryProvider)
    );

    // Register commands
    registerCommands(context, connectionManager, connectionTreeProvider, queryHistoryProvider, savedQueriesProvider, i18n);

    // Register SQL autocomplete provider
    registerCompletionProvider(context, connectionManager);

    context.subscriptions.push(
        createConnectionStatusBar(connectionManager, i18n),
        connectionManager.onDidChangeConnection(() => connectionTreeProvider.refresh())
    );

    // Register cleanup on deactivation
    context.subscriptions.push({
        dispose: () => {
            connectionManager.dispose();
            connectionManagerInstance = null;
        }
    });

    // Show welcome message
    vscode.window.showInformationMessage(i18n.t('messages.welcome'));
}

export function createConnectionStatusBar(manager: ConnectionManager, i18n: I18n): vscode.Disposable {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    const icons = { connecting: 'loading~spin', connected: 'check', disconnected: 'debug-disconnect' };
    const render = () => {
        const status = manager.getConnectionStatus();
        const color = status.state === 'connected' ? manager.getActiveConnection()?.config.color : undefined;
        const label = status.state === 'disconnected'
            ? i18n.t('status.disconnected')
            : i18n.t(`status.${status.state}`, { name: color?.label ? `${color.label}: ${status.name}` : status.name });
        item.text = `$(${icons[status.state]}) DBunny: ${label}`;
        item.tooltip = label;
        item.color = color?.hex;
    };
    item.command = 'dbunny.addConnection';
    render();
    item.show();
    return vscode.Disposable.from(item, manager.onDidChangeConnectionStatus(render));
}

export function deactivate(): void {
    if (connectionManagerInstance) {
        connectionManagerInstance.dispose();
        connectionManagerInstance = null;
    }
    console.log('DBunny extension is now deactivated. Goodbye!');
}
