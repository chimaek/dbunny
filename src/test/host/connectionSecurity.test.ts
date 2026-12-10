import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConnectionManager } from '../../managers/connectionManager';
import { ConnectionConfig, DatabaseConnection } from '../../types/database';
import { QueryTabPanel } from '../../webview/QueryTabPanel';
import { QueryHistoryProvider } from '../../views/queryHistoryView';
import { SavedQueriesProvider } from '../../views/savedQueriesView';
import { I18n } from '../../utils/i18n';
import { createConnectionStatusBar } from '../../extension';
import { ConnectionAttemptError } from '../../utils/diagnostics';

function createManager(connections: ConnectionConfig[] = []) {
    const state = new Map<string, unknown>([['dbunny.connections', connections]]);
    const secrets = new Map<string, string>();
    const context = {
        extensionPath: path.resolve(__dirname, '../../..'),
        globalState: { get: (key: string, fallback: unknown) => state.get(key) ?? fallback, update: async (key: string, value: unknown) => { state.set(key, value); } },
        secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } }
    } as unknown as vscode.ExtensionContext;
    return { manager: new ConnectionManager(context), state, secrets, context };
}

const sqlite = (id: string, database = ':memory:'): ConnectionConfig => ({
    id, name: id, type: 'sqlite', host: '', port: 0, username: '', database
});

suite('Saved query persistence', () => {
    test('bookmarks stay distinct and keep their IDs after a reload', async () => {
        const { manager, context } = createManager();
        try {
            await manager.ready;
            const i18n = I18n.getInstance(context);
            const saved = new SavedQueriesProvider(context, i18n);
            const first = await saved.saveQuery({ name: 'First', query: 'SELECT 1' });
            const second = await saved.saveQuery({ name: 'Second', query: 'SELECT 2' });
            assert.notStrictEqual(first.id, second.id);
            const reloaded = new SavedQueriesProvider(context, i18n);
            assert.deepStrictEqual((await reloaded.getChildren()).map(item => item.savedQuery.id), [first.id, second.id]);
        } finally {
            manager.dispose();
        }
    });
});

suite('ConnectionManager execution and persistence', () => {
    test('connection diagnostics log only classified metadata and reuse one channel until disposal', async () => {
        const { manager, context } = createManager([sqlite('auth-fixture')]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const fixtureValues = ['fixture-user', 'fixture only pass phrase', 'fixture-host.invalid', 'fixture database', 'SELECT fixture_value'];
        const raw = new Error(`password authentication failed for user ${fixtureValues.join('\n')}`);
        const createProvider = manager['createProvider'].bind(manager);
        manager['createProvider'] = config => {
            const provider = createProvider(config);
            provider.connect = async () => { throw raw; };
            return provider;
        };

        const lines: string[] = [];
        const notices: string[] = [];
        const createChannel = vscode.window.createOutputChannel;
        const showError = vscode.window.showErrorMessage;
        let created = 0;
        let openChannels = 0;
        let shown = 0;
        let selectAction = false;
        vscode.window.createOutputChannel = ((name: string) => {
            assert.equal(name, 'DBunny Diagnostics');
            created++;
            openChannels++;
            return {
                name,
                appendLine: (line: string) => { lines.push(line); },
                show: () => { shown++; },
                dispose: () => { openChannels--; }
            } as vscode.OutputChannel;
        }) as typeof createChannel;
        vscode.window.showErrorMessage = (async (message: string, ...actions: unknown[]) => {
            const [action] = actions;
            notices.push(message);
            assert.equal(action, i18n.t('messages.viewDiagnostics'));
            return selectAction ? action : undefined;
        }) as typeof showError;

        try {
            const attempt = () => manager.connect('auth-fixture').then(
                () => assert.fail('Expected connection failure'), (error: unknown) => error
            );
            const error = await attempt();
            assert.ok(error instanceof ConnectionAttemptError);
            assert.equal(error.kind, 'authentication');
            manager.diagnostics.showFailure(error);
            await Promise.resolve();
            assert.equal(shown, 0);

            selectAction = true;
            manager.diagnostics.showFailure(await attempt());
            await Promise.resolve();
            assert.equal(shown, 1);
            assert.equal(created, 1);
            assert.equal(lines.length, 2);
            assert.ok(lines.every(line => /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z stage=connect reason=authentication$/.test(line)));
            assert.ok(fixtureValues.every(value => ![...lines, ...notices].some(line => line.includes(value))));

            manager.dispose();
            assert.equal(openChannels, 0);
            const restarted = createManager().manager;
            try {
                restarted.diagnostics.recordFailure(raw);
                assert.equal(openChannels, 1);
            } finally {
                restarted.dispose();
            }
            assert.equal(openChannels, 0);
        } finally {
            manager.dispose();
            vscode.window.createOutputChannel = createChannel;
            vscode.window.showErrorMessage = showError;
        }
    });

    test('connection test returns a safe classified error when connection and cleanup both fail', async () => {
        const { manager } = createManager();
        const serverDetail = 'mongodb://fixture-user:fixture-text@db.invalid/demo';
        const cleanupDetail = '[synthetic key detail]';
        let disconnectCalls = 0;
        const config = sqlite('failed-test');
        manager['createConnection'] = () => ({
            connect: async () => { throw new Error(`Authentication failed for ${serverDetail}`); },
            disconnect: async () => {
                disconnectCalls++;
                throw new Error(cleanupDetail);
            }
        }) as unknown as DatabaseConnection;
        try {
            const result = await manager.testConnection(config);
            assert.strictEqual(result.success, false);
            if (result.success) { assert.fail('Expected a connection test failure'); }
            assert.strictEqual(result.error.kind, 'authentication');
            assert.match(result.error.message, /username and password/);
            const serialized = JSON.stringify(result);
            assert.ok(!serialized.includes(serverDetail) && !serialized.includes(cleanupDetail));
            assert.strictEqual(disconnectCalls, 1);
            assert.strictEqual(manager.getActiveConnection(), null);
            assert.strictEqual(manager.getAllConnections().length, 0);
        } finally {
            manager.dispose();
        }
    });

    test('connection test reuses saved credentials without activating or persisting the test connection', async () => {
        const { manager } = createManager();
        const config = { ...sqlite('saved-test'), password: 'fixture-only-value' };
        await manager.addConnection(config);
        const original = manager['createConnection'].bind(manager);
        let usedSavedPassword = false;
        manager['createConnection'] = testConfig => {
            usedSavedPassword = testConfig.password === config.password;
            return original(testConfig);
        };
        try {
            assert.deepStrictEqual(await manager.testConnection({ ...config, password: undefined }), { success: true });
            assert.ok(usedSavedPassword);
            assert.strictEqual(manager.getActiveConnection(), null);
            assert.strictEqual(manager.getAllConnections().length, 1);
        } finally {
            manager.dispose();
        }
    });

    test('All exposed connection objects enforce read-only and persist no credential fields', async () => {
        const { manager, state, secrets } = createManager();
        await manager.ready;
        try {
            await manager.addConnection({ id: 'host-test', name: 'Host Test', type: 'sqlite', host: '', port: 0, username: '', database: ':memory:', password: 'dummy-password' });
            await manager.connect('host-test');
            await manager.executeQuery('CREATE TABLE items (id INTEGER)');
            await manager.executeQuery('INSERT INTO items VALUES (1)');
            manager.getActiveConnection()!.config.readOnly = true;
            manager.getConnection('host-test')!.config.readOnly = true;
            await assert.rejects(() => manager.executeQuery('DELETE FROM items'), /Read-Only/);
            await assert.rejects(() => manager.getActiveConnection()!.executeQuery('DELETE FROM items'), /Read-Only/);
            await assert.rejects(() => manager.getConnection('host-test')!.executeQuery('DELETE FROM items'), /Read-Only/);
            assert.strictEqual((await manager.executeQuery('SELECT COUNT(*) AS n FROM items')).rows[0].n, 1);
            assert.strictEqual((state.get('dbunny.connections') as ConnectionConfig[])[0].password, undefined);
            await manager.deleteConnection('host-test');
            assert.ok(!secrets.has('dbunny.credentials.host-test'));
        } finally { await manager.disconnect(); manager.dispose(); }
    });

    test('connecting to the same active database reuses its session and selected database', async () => {
        const { manager } = createManager([sqlite('active')]);
        const events: (DatabaseConnection | null)[] = [];
        const listener = manager.onDidChangeConnection(connection => events.push(connection));
        try {
            await manager.connect('active');
            const active = manager.getActiveConnection()!;
            manager.setSelectedDatabase('selected-context');
            await active.executeQuery('CREATE TEMP TABLE session_marker (value INTEGER)');
            await active.executeQuery('INSERT INTO session_marker VALUES (42)');

            await Promise.all([manager.connect('active'), manager.connect('active')]);
            assert.strictEqual(manager.getActiveConnection(), active);
            assert.strictEqual(manager.getSelectedDatabase(), 'selected-context');
            assert.deepStrictEqual(events, [active]);
            assert.strictEqual((await active.executeQuery('SELECT value FROM session_marker')).rows[0].value, 42);

            await active.disconnect();
            await manager.connect('active');
            assert.notStrictEqual(manager.getActiveConnection(), active);
            assert.ok(manager.getActiveConnection()?.isConnected());
        } finally {
            listener.dispose();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('reselecting a connection during an edit waits for the saved settings', async () => {
        const config = sqlite('editing');
        const { manager } = createManager([config]);
        const store = manager['credentialStore'];
        const save = store.save.bind(store);
        let startSave!: () => void;
        let finishSave!: () => void;
        const saving = new Promise<void>(resolve => { startSave = resolve; });
        const saveGate = new Promise<void>(resolve => { finishSave = resolve; });
        store.save = async updated => {
            startSave();
            await saveGate;
            return save(updated);
        };

        try {
            const previous = await manager.ensureConnection(config.id);
            const update = manager.updateConnection({ ...config, name: 'Edited connection', readOnly: true });
            await saving;
            const reconnect = manager.ensureConnection(config.id);
            await new Promise(resolve => setImmediate(resolve));
            const activeDuringSave = manager.getActiveConnection();

            finishSave();
            await update;
            const current = await reconnect;
            assert.strictEqual(activeDuringSave, null);
            assert.strictEqual(previous.isConnected(), false);
            assert.notStrictEqual(current, previous);
            assert.strictEqual(current.config.name, 'Edited connection');
            assert.strictEqual(current.config.readOnly, true);
            assert.strictEqual(await manager.ensureConnection(config.id), current);
        } finally {
            finishSave();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('ensureConnection waits for restoration and reuses the live guarded connection', async () => {
        const { manager } = createManager([sqlite('restored')]);
        try {
            const connection = await manager.ensureConnection('restored');
            assert.strictEqual(connection, manager.getActiveConnection());
            assert.notStrictEqual(connection, manager.getConnection('restored'));
            assert.ok(connection.isConnected());
            await connection.executeQuery('CREATE TABLE items (id INTEGER)');
            await connection.executeQuery('INSERT INTO items VALUES (1)');
            assert.strictEqual(await manager.ensureConnection('restored'), connection);
            assert.strictEqual((await connection.executeQuery('SELECT COUNT(*) AS n FROM items')).rows[0].n, 1);
            connection.config.readOnly = true;
            await assert.rejects(() => connection.executeQuery('DELETE FROM items'), /Read-Only/);
        } finally { await manager.disconnect(); manager.dispose(); }
    });

    test('ensureConnection switches A/B/A and never falls back for missing or failed targets', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dbunny-ensure-'));
        const { manager } = createManager([
            sqlite('a', path.join(directory, 'a.db')),
            sqlite('b', path.join(directory, 'b.db')),
            sqlite('broken', directory)
        ]);
        try {
            const a = await manager.ensureConnection('a');
            await a.executeQuery('CREATE TABLE marker (value TEXT)');
            await a.executeQuery("INSERT INTO marker VALUES ('A')");
            const b = await manager.ensureConnection('b');
            await b.executeQuery('CREATE TABLE marker (value TEXT)');
            await b.executeQuery("INSERT INTO marker VALUES ('B')");
            assert.strictEqual((await b.executeQuery('SELECT value FROM marker')).rows[0].value, 'B');
            assert.strictEqual(a.isConnected(), false);
            const restored = await manager.ensureConnection('a');
            assert.strictEqual(restored.config.id, 'a');
            assert.strictEqual((await restored.executeQuery('SELECT value FROM marker')).rows[0].value, 'A');
            await assert.rejects(() => manager.ensureConnection('missing'), /Connection not found/);
            assert.strictEqual(manager.getActiveConnection(), restored);
            assert.ok(restored.isConnected());
            await restored.disconnect();
            const reconnected = await manager.ensureConnection('a');
            assert.notStrictEqual(reconnected, restored);
            assert.strictEqual((await reconnected.executeQuery('SELECT value FROM marker')).rows[0].value, 'A');
            await assert.rejects(() => manager.ensureConnection('broken'), { kind: 'unknown' });
            assert.strictEqual(manager.getActiveConnection(), null);
            const recovered = await manager.ensureConnection('b');
            assert.strictEqual((await recovered.executeQuery('SELECT value FROM marker')).rows[0].value, 'B');
        } finally {
            await manager.disconnect();
            manager.dispose();
            assert.strictEqual(path.dirname(directory), path.resolve(os.tmpdir()));
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('connection switches leave the active query and tab selection intact', async () => {
        const a = sqlite('running-a');
        const b = sqlite('running-b');
        const { manager, context } = createManager([a, b]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        let signalStart!: () => void;
        let release!: () => void;
        const started = new Promise<void>(resolve => { signalStart = resolve; });
        const queryGate = new Promise<void>(resolve => { release = resolve; });
        const query = 'SELECT 42 AS value';
        let activeQuery: ReturnType<DatabaseConnection['executeQuery']> | undefined;
        let panel: QueryTabPanel | undefined;
        let connectsToB = 0;
        const createProvider = manager['createProvider'].bind(manager);
        manager['createProvider'] = config => {
            const provider = createProvider(config);
            if (config.id === a.id) {
                const executeQuery = provider.executeQuery.bind(provider);
                provider.executeQuery = async (sql, ...args) => {
                    if (sql === query) {
                        signalStart();
                        await queryGate;
                    }
                    return executeQuery(sql, ...args);
                };
            } else if (config.id === b.id) {
                const connect = provider.connect.bind(provider);
                provider.connect = async () => { connectsToB++; await connect(); };
            }
            return provider;
        };

        try {
            const connection = await manager.ensureConnection(a.id);
            panel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, new QueryHistoryProvider(context, i18n));
            const tab = panel['_tabs'][0];
            activeQuery = connection.executeQuery(query);
            await started;

            await assert.rejects(() => manager.connect(b.id), {
                message: i18n.t('messages.connectionSwitchWhileExecuting')
            });
            await panel['_setTabConnection'](tab.id, b.id);
            assert.strictEqual(tab.connectionId, a.id);
            assert.strictEqual(manager.getActiveConnection(), connection);
            assert.strictEqual(connectsToB, 0);

            release();
            assert.deepStrictEqual((await activeQuery).rows, [{ value: 42 }]);
            await panel['_setTabConnection'](tab.id, b.id);
            assert.strictEqual(tab.connectionId, b.id);
            assert.strictEqual(manager.getActiveConnection()?.config.id, b.id);
            assert.strictEqual(connectsToB, 1);
        } finally {
            release();
            await activeQuery?.catch(() => undefined);
            panel?.dispose();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('a connection can be switched after the last queued query fails', async () => {
        const a = sqlite('failing-queue-a');
        const b = sqlite('failing-queue-b');
        const { manager, context } = createManager([a, b]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const switchError = { message: i18n.t('messages.connectionSwitchWhileExecuting') };
        const firstQuery = 'SELECT value FROM missing_first_fixture';
        const secondQuery = 'SELECT value FROM missing_second_fixture';
        let releaseFirst!: () => void;
        let releaseSecond!: () => void;
        const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
        const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
        const expectedFailures: Promise<void>[] = [];
        const createProvider = manager['createProvider'].bind(manager);
        manager['createProvider'] = config => {
            const provider = createProvider(config);
            if (config.id === a.id) {
                const execute = provider.executeQuery.bind(provider);
                provider.executeQuery = async (query, ...args) => {
                    if (query === firstQuery) { await firstGate; }
                    if (query === secondQuery) { await secondGate; }
                    return execute(query, ...args);
                };
            }
            return provider;
        };

        try {
            const connection = await manager.ensureConnection(a.id);
            expectedFailures.push(
                assert.rejects(connection.executeQuery(firstQuery), /no such table: missing_first_fixture/i),
                assert.rejects(connection.executeQuery(secondQuery), /no such table: missing_second_fixture/i)
            );
            await assert.rejects(() => manager.connect(b.id), switchError);

            releaseFirst();
            await expectedFailures[0];
            await assert.rejects(() => manager.connect(b.id), switchError);
            assert.strictEqual(manager.getActiveConnection(), connection);

            releaseSecond();
            await expectedFailures[1];
            const switched = await manager.ensureConnection(b.id);
            assert.strictEqual(manager.getActiveConnection(), switched);
            assert.strictEqual(switched.config.id, b.id);
            assert.deepStrictEqual((await switched.executeQuery('SELECT 1 AS value')).rows, [{ value: 1 }]);
        } finally {
            releaseFirst();
            releaseSecond();
            await Promise.allSettled(expectedFailures);
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('query badges and the status bar follow connection attempts, failure and disconnect', async () => {
        const { manager, context } = createManager([sqlite('status-a'), sqlite('status-b'), sqlite('failed')]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        let release!: () => void;
        let signalAttempt!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const attempting = new Promise<void>(resolve => { signalAttempt = resolve; });
        const createProvider = manager['createProvider'].bind(manager);
        manager['createProvider'] = config => {
            const provider = createProvider(config);
            if (config.id === 'failed') {
                provider.connect = async () => {
                    signalAttempt();
                    await gate;
                    throw new Error('Fixture connection failed');
                };
            }
            return provider;
        };

        let bar!: vscode.StatusBarItem;
        const createItem = vscode.window.createStatusBarItem;
        vscode.window.createStatusBarItem = () => (bar = createItem(vscode.StatusBarAlignment.Right, 100));
        let statusBar: vscode.Disposable;
        try {
            statusBar = createConnectionStatusBar(manager, i18n);
        } finally {
            vscode.window.createStatusBarItem = createItem;
        }
        let panel: QueryTabPanel | undefined;
        let attempted: Promise<void> | undefined;
        const disconnected = i18n.t('status.disconnected');
        const connected = (name: string) => i18n.t('status.connected', { name });
        try {
            assert.equal(bar.tooltip, disconnected);
            await manager.connect('status-a');
            panel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, new QueryHistoryProvider(context, i18n));
            const [first] = panel['_tabs'];
            panel.addNewTab();
            panel['_switchTab'](first.id);
            assert.deepEqual(panel['_getConnectionBadge'](), { state: 'connected', label: connected('status-a') });
            assert.equal(bar.tooltip, connected('status-a'));

            attempted = assert.rejects(manager.connect('failed'), { kind: 'unknown' });
            await attempting;
            const connecting = i18n.t('status.connecting', { name: 'failed' });
            assert.deepEqual(panel['_getConnectionBadge'](), { state: 'connecting', label: connecting });
            assert.equal(bar.tooltip, connecting);

            release();
            await attempted;
            assert.equal(bar.tooltip, disconnected);
            assert.deepEqual(panel['_getConnectionBadge'](), { state: 'disconnected', label: `status-a · ${disconnected}` });

            await panel['_setTabConnection'](first.id, 'status-b');
            assert.deepEqual(panel['_getConnectionBadge'](), { state: 'connected', label: connected('status-b') });
            panel['_switchTab'](panel['_tabs'][1].id);
            assert.equal(bar.tooltip, connected('status-b'));
            assert.deepEqual(panel['_getConnectionBadge'](), { state: 'disconnected', label: `status-a · ${disconnected}` });

            await manager.disconnect();
            panel['_switchTab'](first.id);
            assert.equal(bar.tooltip, disconnected);
            assert.deepEqual(panel['_getConnectionBadge'](), { state: 'disconnected', label: `status-b · ${disconnected}` });
        } finally {
            release();
            await attempted?.catch(() => undefined);
            panel?.dispose();
            statusBar.dispose();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('Query tabs execute against their own databases after A/B/A switches', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dbunny-query-tabs-'));
        const { manager, context } = createManager([
            sqlite('tab-a', path.join(directory, 'a.db')),
            sqlite('tab-b', path.join(directory, 'b.db'))
        ]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const history = new QueryHistoryProvider(context, i18n);
        let panel: QueryTabPanel | undefined;
        try {
            for (const id of ['tab-a', 'tab-b']) {
                const connection = await manager.ensureConnection(id);
                await connection.executeQuery('CREATE TABLE marker (value TEXT)');
                await connection.executeQuery(`INSERT INTO marker VALUES ('${id}')`);
            }
            panel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, history);
            const a = panel['_tabs'][0];
            Object.assign(a, { connectionId: 'tab-a', connectionName: 'A', databaseName: path.join(directory, 'a.db'), query: 'SELECT value FROM marker' });
            panel.addNewTab();
            const b = panel['_tabs'][1];
            Object.assign(b, { connectionId: 'tab-b', connectionName: 'B', databaseName: path.join(directory, 'b.db'), query: 'SELECT value FROM marker' });
            for (const tab of [a, b, a]) {
                panel['_switchTab'](tab.id);
                await panel['_executeQuery'](tab.id);
                assert.strictEqual(tab.error, null);
                assert.strictEqual(tab.results?.rows[0].value, tab.connectionId);
                assert.strictEqual(manager.getActiveConnection()?.config.id, tab.connectionId);
                assert.strictEqual(tab.isExecuting, false);
            }
            assert.strictEqual(history.getHistory().length, 3);
            assert.ok(history.getHistory().every(entry => entry.status === 'success'));
        } finally {
            panel?.dispose();
            await manager.disconnect();
            manager.dispose();
            assert.strictEqual(path.dirname(directory), path.resolve(os.tmpdir()));
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('running query tabs stay open until execution settles and native disposal skips rendering', async () => {
        const { manager, context } = createManager([sqlite('closing-tab')]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const history = new QueryHistoryProvider(context, i18n);
        const warnings: string[] = [];
        const showWarning = vscode.window.showWarningMessage;
        vscode.window.showWarningMessage = async (message: string) => { warnings.push(message); return undefined; };
        let panel: QueryTabPanel | undefined;
        try {
            await manager.ensureConnection('closing-tab');
            const ensureConnection = manager.ensureConnection.bind(manager);
            let gate = Promise.resolve();
            manager.ensureConnection = async id => {
                await gate;
                return ensureConnection(id);
            };
            const startPaused = (queryPanel: QueryTabPanel, tabId: string) => {
                let release!: () => void;
                gate = new Promise<void>(resolve => { release = resolve; });
                return { release, query: queryPanel['_executeQuery'](tabId) };
            };

            const queryPanel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, history);
            panel = queryPanel;
            const anchor = queryPanel['_tabs'][0];
            for (const [sql, status] of [
                ['SELECT 1 AS value', 'success'],
                ['SELECT value FROM missing_fixture_table', 'error']
            ]) {
                queryPanel.addNewTab();
                const tab = queryPanel['_tabs'][1];
                const initialQuery = tab.query;
                tab.query = sql;
                const running = startPaused(queryPanel, tab.id);
                try {
                    assert.strictEqual(tab.isExecuting, true);
                    await queryPanel['_closeTab'](tab.id);
                    assert.deepStrictEqual(queryPanel['_tabs'].map(item => item.id), [anchor.id, tab.id]);
                    assert.strictEqual(queryPanel['_activeTabId'], tab.id);
                } finally {
                    running.release();
                    await running.query;
                }

                assert.strictEqual(history.getHistory()[0].status, status);
                assert.strictEqual(tab.isExecuting, false);
                queryPanel['_updateQuery'](tab.id, initialQuery);
                await queryPanel['_closeTab'](tab.id);
                assert.deepStrictEqual(queryPanel['_tabs'].map(item => item.id), [anchor.id]);
                assert.strictEqual(queryPanel['_activeTabId'], anchor.id);
            }
            assert.deepStrictEqual(warnings, Array(2).fill(i18n.t('queryTabs.closeTabWhileExecuting')));

            anchor.query = 'SELECT 2 AS value';
            const running = startPaused(queryPanel, anchor.id);
            try {
                queryPanel['_panel'].dispose();
            } finally {
                running.release();
                await running.query;
            }
            assert.strictEqual(anchor.isExecuting, false);
            assert.strictEqual(history.getHistory()[0].status, 'success');
            assert.strictEqual(QueryTabPanel.currentPanel, undefined);
        } finally {
            vscode.window.showWarningMessage = showWarning;
            panel?.dispose();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('closing an edited query requires confirmation for the current draft', async () => {
        const { manager, context } = createManager();
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const keepEditing = i18n.t('queryTabs.keepEditing');
        const discard = i18n.t('queryTabs.discardDraft');
        let choice = keepEditing;
        let prompts = 0;
        let response = Promise.resolve();
        const showWarning = vscode.window.showWarningMessage;
        vscode.window.showWarningMessage = (async (_message: string, options: vscode.MessageOptions, ...items: vscode.MessageItem[]) => {
            prompts++;
            assert.ok(options.modal);
            assert.equal(items.find(item => item.isCloseAffordance)?.title, keepEditing);
            await response;
            return items.find(item => item.title === choice);
        }) as typeof showWarning;

        let panel: QueryTabPanel | undefined;
        try {
            await manager.ready;
            const editor = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, new QueryHistoryProvider(context, i18n));
            panel = editor;
            const draft = editor['_tabs'][0];
            editor.addNewTab();
            const clean = editor['_tabs'][1];
            const initialQuery = clean.query;
            editor['_updateQuery'](clean.id, 'SELECT 42');
            editor['_renameTab'](clean.id, 'Renamed tab');
            editor['_clearResults'](clean.id);
            editor['_updateQuery'](clean.id, initialQuery);
            await editor['_closeTab'](clean.id);
            assert.deepEqual(editor['_tabs'], [draft]);
            assert.equal(prompts, 0);

            editor['_updateQuery'](draft.id, 'SELECT 1');
            await vscode.commands.executeCommand('dbunny.closeQueryTab');
            assert.deepEqual(editor['_tabs'], [draft]);
            assert.equal(draft.query, 'SELECT 1');
            assert.equal(prompts, 1);

            let finish!: () => void;
            response = new Promise<void>(resolve => { finish = resolve; });
            choice = discard;
            const closing = editor['_closeTab'](draft.id);
            try {
                await editor['_closeTab'](draft.id);
                assert.equal(prompts, 2);
                editor['_updateQuery'](draft.id, 'SELECT 2');
            } finally {
                finish();
                await closing;
            }
            assert.deepEqual(editor['_tabs'], [draft]);
            assert.equal(draft.query, 'SELECT 2');

            editor.addNewTab();
            const sibling = editor['_tabs'][1];
            await editor['_closeTab'](draft.id);
            assert.equal(prompts, 3);
            assert.deepEqual(editor['_tabs'], [sibling]);
        } finally {
            vscode.window.showWarningMessage = showWarning;
            panel?.dispose();
            manager.dispose();
        }
    });

    test('a busy query tab ignores repeated execution requests and accepts a new query after failure', async () => {
        const { manager, context } = createManager([sqlite('busy-tab')]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const history = new QueryHistoryProvider(context, i18n);
        let panel: QueryTabPanel | undefined;
        let release!: () => void;
        const connectionGate = new Promise<void>(resolve => { release = resolve; });
        try {
            await manager.ensureConnection('busy-tab');
            const resolveConnection = manager.ensureConnection.bind(manager);
            let connectionRequests = 0;
            manager.ensureConnection = async id => {
                connectionRequests++;
                await connectionGate;
                return resolveConnection(id);
            };

            panel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, history);
            const tab = panel['_tabs'][0];
            const badQuery = 'SELECT value FROM missing_fixture_table';
            tab.query = badQuery;
            const first = panel['_executeQuery'](tab.id);
            const duplicate = panel['_executeQuery'](tab.id);
            const parameterSubmit = panel['_executeQuery'](tab.id, {});
            const requestsWhileBusy = connectionRequests;

            release();
            await Promise.all([first, duplicate, parameterSubmit]);
            assert.strictEqual(requestsWhileBusy, 1);
            assert.match(tab.error || '', /no such table/i);
            assert.strictEqual(tab.isExecuting, false);
            assert.strictEqual(history.getHistory().length, 1);

            tab.query = 'SELECT 1 AS value';
            await panel['_executeQuery'](tab.id);
            assert.strictEqual(tab.error, null);
            assert.strictEqual(tab.isExecuting, false);
            assert.strictEqual(tab.results?.rows[0].value, 1);
            assert.deepStrictEqual(history.getHistory().map(entry => entry.status), ['success', 'error']);
        } finally {
            release();
            panel?.dispose();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('a parameter submission releases the execution lock if rendering the busy state fails', async () => {
        const { manager, context } = createManager([sqlite('param-tab')]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const history = new QueryHistoryProvider(context, i18n);
        let panel: QueryTabPanel | undefined;
        try {
            await manager.ensureConnection('param-tab');
            const queryPanel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, history);
            panel = queryPanel;
            const tab = queryPanel['_tabs'][0];
            tab.query = 'SELECT {{value}} AS value';
            await queryPanel['_executeQuery'](tab.id);
            assert.strictEqual(tab.isExecuting, false);
            assert.strictEqual(history.getHistory().length, 0);

            const update = queryPanel['_update'].bind(queryPanel);
            queryPanel['_update'] = () => {
                queryPanel['_update'] = update;
                throw new Error('Fixture busy state render failed');
            };
            const [attempt] = await Promise.allSettled([queryPanel['_executeQuery'](tab.id, { value: '2' })]);
            assert.strictEqual(tab.isExecuting, false);
            assert.strictEqual(attempt.status, 'fulfilled');
            assert.match(tab.error || '', /Fixture busy state render failed/);

            await queryPanel['_executeQuery'](tab.id, { value: '3' });
            assert.strictEqual(tab.error, null);
            assert.strictEqual(tab.isExecuting, false);
            assert.deepStrictEqual(tab.results?.rows, [{ value: 3 }]);
            assert.deepStrictEqual(history.getHistory().map(entry => entry.status), ['success', 'error']);
        } finally {
            panel?.dispose();
            await manager.disconnect();
            manager.dispose();
        }
    });

    test('Query tabs isolate reconnect failures and release busy state even if history storage fails', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dbunny-query-recovery-'));
        const { manager, context } = createManager([
            sqlite('healthy', path.join(directory, 'healthy.db')),
            sqlite('broken', directory)
        ]);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        const history = new QueryHistoryProvider(context, i18n);
        const originalUpdate = context.globalState.update;
        let panel: QueryTabPanel | undefined;
        try {
            const healthy = await manager.ensureConnection('healthy');
            await healthy.executeQuery('CREATE TABLE marker (value TEXT)');
            await healthy.executeQuery("INSERT INTO marker VALUES ('healthy')");
            panel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, history);
            const tab = panel['_tabs'][0];
            Object.assign(tab, { connectionId: 'broken', connectionName: 'Broken', databaseName: directory, query: "INSERT INTO marker VALUES ('unexpected')" });
            await panel['_executeQuery'](tab.id);
            assert.equal(tab.error, i18n.t('connection.testError.unknown'));
            assert.strictEqual(tab.results, null);
            assert.strictEqual(tab.isExecuting, false);
            assert.strictEqual(history.getHistory()[0].connectionId, 'broken');
            assert.strictEqual(history.getHistory()[0].status, 'error');
            const untouched = await manager.ensureConnection('healthy');
            assert.deepStrictEqual((await untouched.executeQuery('SELECT value FROM marker')).rows, [{ value: 'healthy' }]);

            context.globalState.update = async (key: string, value: unknown) => {
                if (key === 'dbunny.queryHistory') { throw new Error('History storage unavailable'); }
                await originalUpdate(key, value);
            };
            await assert.rejects(() => panel!['_executeQuery'](tab.id), /History storage unavailable/);
            assert.strictEqual(tab.isExecuting, false);
            assert.equal(tab.error, i18n.t('connection.testError.unknown'));
            assert.strictEqual(tab.results, null);

            context.globalState.update = originalUpdate;
            const recoveredPath = path.join(directory, 'recovered.db');
            await manager.updateConnection(sqlite('broken', recoveredPath));
            Object.assign(tab, { databaseName: recoveredPath, query: "SELECT 'recovered' AS value" });
            await panel['_executeQuery'](tab.id);
            assert.strictEqual(tab.error, null);
            assert.strictEqual(tab.isExecuting, false);
            assert.deepStrictEqual(panel['_tabs'][0].results?.rows, [{ value: 'recovered' }]);
            assert.strictEqual(manager.getActiveConnection()?.config.id, 'broken');
        } finally {
            context.globalState.update = originalUpdate;
            panel?.dispose();
            await manager.disconnect();
            manager.dispose();
            assert.strictEqual(path.dirname(directory), path.resolve(os.tmpdir()));
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
