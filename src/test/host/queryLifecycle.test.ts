import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../../managers/connectionManager';
import type { ConnectionConfig } from '../../types/database';
import { I18n } from '../../utils/i18n';
import { QueryHistoryProvider } from '../../views/queryHistoryView';
import { QueryTabPanel } from '../../webview/QueryTabPanel';
import { testPort } from '../integration/testConfig';

suite('PostgreSQL query lifecycle', () => {
    let manager: ConnectionManager;
    let i18n: I18n;
    let panel: QueryTabPanel;
    let history: QueryHistoryProvider;

    suiteSetup(function () {
        if (process.env.DBUNNY_RUN_QUERY_LIFECYCLE !== '1') { this.skip(); }
    });

    setup(async () => {
        const username = process.env.DBUNNY_TEST_POSTGRES_USER;
        const password = process.env.DBUNNY_TEST_POSTGRES_PASSWORD;
        assert.ok(username && password, 'Provide the credentials of the dedicated PostgreSQL fixture');
        const state = new Map<string, unknown>();
        const secrets = new Map<string, string>();
        const context = {
            extensionPath: path.resolve(__dirname, '../../..'),
            globalState: {
                get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
                update: async (key: string, value: unknown) => { state.set(key, value); }
            },
            secrets: {
                get: async (key: string) => secrets.get(key),
                store: async (key: string, value: string) => { secrets.set(key, value); },
                delete: async (key: string) => { secrets.delete(key); }
            }
        } as unknown as vscode.ExtensionContext;
        manager = new ConnectionManager(context);
        i18n = I18n.getInstance(context);
        await i18n.initialize();
        const a: ConnectionConfig = {
            id: 'a', name: 'Fixture A', type: 'postgres', host: '127.0.0.1', port: testPort('postgres'),
            database: 'mydb', username, password
        };
        await manager.addConnection(a);
        await manager.addConnection({ ...a, id: 'b', name: 'Fixture B', database: 'postgres' });
        await manager.addConnection({ ...a, id: 'denied', name: 'Fixture denied', username: 'dbunny_missing_fixture_role' });
        history = new QueryHistoryProvider(context, i18n);
        panel = QueryTabPanel.createOrShow(vscode.Uri.file(context.extensionPath), manager, i18n, history);
    });

    teardown(async () => {
        panel?.dispose();
        try {
            await manager?.disconnect();
        } finally {
            manager?.dispose();
        }
    });

    test('runs A, B and A against the database assigned to each tab', async () => {
        const [a] = panel['_tabs'];
        await panel['_setTabConnection'](a.id, 'a');
        panel.addNewTab();
        const [, b] = panel['_tabs'];
        // 새 탭의 DB 목록 요청이 시작된 직후 다른 연결을 선택한다.
        await panel['_setTabConnection'](b.id, 'b');
        assert.strictEqual(b.connectionId, 'b');

        for (const [tab, id, database] of [[a, 'a', 'mydb'], [b, 'b', 'postgres'], [a, 'a', 'mydb']] as const) {
            panel['_switchTab'](tab.id);
            panel['_updateQuery'](tab.id, 'SELECT current_database() AS db');
            await panel['_executeQuery'](tab.id);
            assert.strictEqual(tab.error, null);
            assert.deepStrictEqual(tab.results?.rows, [{ db: database }]);
            assert.strictEqual(manager.getActiveConnection()?.config.id, id);
        }
        assert.deepStrictEqual(history.getHistory().map(entry => entry.connectionId), ['a', 'b', 'a']);
    });

    test('sends one running SQL statement and keeps its connection and tab', async () => {
        const slowQuery = 'SELECT 1 AS value FROM pg_sleep(2)';
        let sent = 0;
        let signalStart!: () => void;
        let release!: () => void;
        const started = new Promise<void>(resolve => { signalStart = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        const createProvider = manager['createProvider'].bind(manager);
        manager['createProvider'] = config => {
            const provider = createProvider(config);
            if (config.id === 'a') {
                const execute = provider.executeQuery.bind(provider);
                provider.executeQuery = async (sql, ...args) => {
                    if (sql !== slowQuery) { return execute(sql, ...args); }
                    sent++;
                    signalStart();
                    const result = await execute(sql, ...args);
                    await gate;
                    return result;
                };
            }
            return provider;
        };

        const [tab] = panel['_tabs'];
        await panel['_setTabConnection'](tab.id, 'a');
        assert.strictEqual(manager.getActiveConnection()?.config.id, 'a');
        panel['_updateQuery'](tab.id, slowQuery);
        const running = panel['_executeQuery'](tab.id);
        const requests = [running];
        try {
            await Promise.race([started, running.then(() => assert.fail('The query finished before reaching PostgreSQL'))]);
            requests.push(panel['_executeQuery'](tab.id));
            await assert.rejects(manager.connect('b'), { message: i18n.t('messages.connectionSwitchWhileExecuting') });
            await panel['_closeTab'](tab.id);
            assert.strictEqual(panel['_tabs'][0], tab);
        } finally {
            release();
            await Promise.all(requests);
        }
        assert.strictEqual(sent, 1);
        assert.strictEqual(tab.isExecuting, false);
        assert.deepStrictEqual(tab.results?.rows, [{ value: 1 }]);
        assert.strictEqual(history.getHistory().length, 1);
    });

    test('leaves the original tab assignment on authentication failure and runs again after recovery', async () => {
        const [tab] = panel['_tabs'];
        const recordFailure = manager.diagnostics.recordFailure.bind(manager.diagnostics);
        let reason: string | undefined;
        manager.diagnostics.recordFailure = error => {
            const classified = recordFailure(error);
            reason = classified.kind;
            return classified;
        };
        await panel['_setTabConnection'](tab.id, 'a');
        panel['_updateQuery'](tab.id, 'SELECT 1 AS value');
        await panel['_setTabConnection'](tab.id, 'denied');
        assert.strictEqual(reason, 'authentication');
        assert.strictEqual(tab.connectionId, 'a');
        assert.strictEqual(tab.query, 'SELECT 1 AS value');
        assert.strictEqual(manager.getConnectionStatus().state, 'disconnected');
        assert.strictEqual(panel['_getConnectionBadge']().state, 'disconnected');

        await panel['_executeQuery'](tab.id);
        assert.strictEqual(tab.isExecuting, false);
        assert.strictEqual(tab.error, null);
        assert.deepStrictEqual(tab.results?.rows, [{ value: 1 }]);
        assert.strictEqual(manager.getActiveConnection()?.config.id, 'a');
    });
});
