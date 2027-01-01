import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { createServer } from 'node:net';
import { testPort } from '../integration/testConfig';
import { ConnectionManager } from '../../managers/connectionManager';
import type { ConnectionConfig } from '../../types/database';
import { I18n } from '../../utils/i18n';
import { ConnectionFormPanel } from '../../webview/ConnectionFormPanel';

suite('Connection form Webview', () => {
    teardown(() => ConnectionFormPanel.currentPanel?.dispose());

    test('test and save focus the first invalid field and keep edits through engine changes', async () => {
        const { extensionUri, extensionPath } = vscode.extensions.getExtension('chimaek.dbunny')!;
        const i18n = I18n.getInstance({ extensionPath } as vscode.ExtensionContext);
        await i18n.initialize();
        const tests: ConnectionConfig[] = [];
        const saves: ConnectionConfig[] = [];
        const manager = {
            testConnection: async (config: ConnectionConfig) => {
                tests.push(config);
                return { success: true };
            },
            generateConnectionId: () => 'isolated-form',
            addConnection: async (config: ConnectionConfig) => { saves.push(config); }
        } as unknown as ConnectionManager;
        ConnectionFormPanel.createOrShow(extensionUri, manager, i18n);
        const webview = ConnectionFormPanel.currentPanel!['_panel'].webview;
        const nonce = webview.html.match(/<script nonce="([^"]+)"/)?.[1];
        assert.ok(nonce);
        const observed = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Form did not report its rendered state')), 15000);
            const listener = webview.onDidReceiveMessage(event => {
                if (event.command !== 'formProbe') { return; }
                clearTimeout(timer);
                listener.dispose();
                try {
                    assert.deepEqual(event.steps, ['name', 'port', 'port', 'port', 'sqlitePath']);
                    assert.ok(event.inline && event.kept && event.local && event.restore && event.layout);
                    resolve();
                } catch (error) { reject(error); }
            });
        });
        // Run the shipped form handlers with real keyboard focus inside the isolated test Webview.
        const closed = new Promise<void>(resolve => ConnectionFormPanel.currentPanel!['_panel'].onDidDispose(() => resolve()));
        const probe = `<script nonce="${nonce}">
            window.addEventListener('load', () => {
                const steps = [];
                const enter = (key, text) => {
                    const field = document.getElementById(key);
                    field.value = text;
                    field.dispatchEvent(new Event('input', {bubbles:true}));
                };
                const check = id => {
                    document.getElementById(id).click();
                    steps.push(document.activeElement.id);
                };
                check('testBtn');
                enter('name','Orders');
                for (const port of ['0', '65536', '3306x']) {
                    enter('port', port);
                    check('saveBtn');
                }
                const inline = document.querySelector('#port[aria-invalid=true]') &&
                    document.querySelector('#portError').getBoundingClientRect().height > 0;
                enter('port','3307');
                document.getElementById('useSSH').click();
                enter('type','sqlite');
                check('testBtn');
                const local = document.getElementById('sshFields').hidden && document.getElementById('connectionFields').hidden;
                enter('sqlitePath', '/fixture/orders.db');
                const kept = document.getElementById('name').value === 'Orders';
                enter('type','mysql');
                const restore = document.getElementById('port').value === '3307';
                enter('type','sqlite');
                const layout = getComputedStyle(document.querySelector('.workspace')).display === 'grid';
                window.addEventListener('message', event => {
                    if (event.data.command === 'testing' && !event.data.status) {
                        vscode.postMessage({command:'formProbe',steps,inline,kept,local,restore,layout});
                        document.getElementById('saveBtn').click();
                    }
                });
                document.getElementById('testBtn').click();
            });
        </script>`;
        webview.html = webview.html.replace('</body>', probe + '</body>');
        await observed;
        await closed;
        assert.equal(tests.length, 1);
        assert.equal(tests[0].database, '/fixture/orders.db');
        assert.equal(tests[0].ssh, undefined);
        assert.deepEqual(saves, [{ ...tests[0], id: 'isolated-form' }]);
    });

    test('save only persists a profile without connecting, even after a failed connection test', async () => {
        const { extensionUri, extensionPath } = vscode.extensions.getExtension('chimaek.dbunny')!;
        const i18n = I18n.getInstance({ extensionPath } as vscode.ExtensionContext);
        await i18n.initialize();
        const writes: ConnectionConfig[] = [];
        const commands: string[] = [];
        let tested = 0;
        let connects = 0;
        const manager = {
            generateConnectionId: () => 'saved-config',
            addConnection: async (data: ConnectionConfig) => {
                writes.push(data);
                if (writes.length === 1) { throw new Error('Simulated storage failure'); }
            },
            testConnection: async () => {
                tested++;
                return { success: false, error: { kind: 'unknown' } };
            },
            connect: async () => { connects++; }
        } as unknown as ConnectionManager;
        ConnectionFormPanel.createOrShow(extensionUri, manager, i18n);
        const panel = ConnectionFormPanel.currentPanel!['_panel'];
        const webview = panel.webview;
        const nonce = webview.html.match(/<script nonce="([^"]+)"/)?.[1];
        assert.ok(nonce);
        const closed = new Promise<void>(resolve => panel.onDidDispose(() => resolve()));
        const messages = webview.onDidReceiveMessage(event => commands.push(event.command));
        const probe = `<script nonce="${nonce}">
            window.addEventListener('load', () => {
                const nameField = document.getElementById('name');
                const button = document.getElementById('saveBtn');
                const test = document.getElementById('testBtn');
                nameField.value = 'Offline orders';
                nameField.dispatchEvent(new Event('input', { bubbles: true }));
                window.addEventListener('message', ({data}) => {
                    if (data.command === 'saveFailed') {
                        if (nameField.value === 'Offline orders' && document.activeElement === button && !button.disabled) {
                            test.click();
                        }
                    } else if (data.command === 'testing' && !data.status) {
                        if (document.getElementById('testMessage').classList.contains('failure')) {
                            button.click();
                        }
                    }
                });
                form.requestSubmit();
                form.requestSubmit();
            });
        </script>`;
        try {
            webview.html = webview.html.replace('</body>', probe + '</body>');
            await closed;
            assert.deepEqual(commands, ['saveOnly', 'test', 'saveOnly']);
            assert.equal(tested, 1);
            assert.equal(connects, 0);
            assert.equal(writes.length, 2);
            assert.deepEqual(writes[0], writes[1]);
            assert.equal(writes[1].name, 'Offline orders');
        } finally { messages.dispose(); }
    });

    test('save only never opens a socket on a closed port or the dedicated PostgreSQL fixture', async function () {
        if (process.env.DBUNNY_RUN_QUERY_LIFECYCLE !== '1') { this.skip(); }
        this.timeout(35000);
        const username = process.env.DBUNNY_TEST_POSTGRES_USER;
        const password = process.env.DBUNNY_TEST_POSTGRES_PASSWORD;
        assert.ok(username && password, 'Provide the dedicated PostgreSQL fixture credentials');
        const { extensionUri, extensionPath } = vscode.extensions.getExtension('chimaek.dbunny')!;
        const secrets = new Map<string, string>();
        const state = new Map<string, unknown>();
        const context = {
            extensionPath,
            globalState: {
                get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
                update: async (key: string, v: unknown) => { state.set(key, v); }
            },
            secrets: {
                get: async (key: string) => secrets.get(key),
                store: async (key: string, v: string) => { secrets.set(key, v); },
                delete: async (key: string) => { secrets.delete(key); }
            }
        } as unknown as vscode.ExtensionContext;
        const manager = new ConnectionManager(context);
        const i18n = I18n.getInstance(context);
        await i18n.initialize();
        let attempts = 0;
        const create = manager['createProvider'].bind(manager);
        manager['createProvider'] = config => {
            const provider = create(config);
            const connect = provider.connect.bind(provider);
            provider.connect = async () => { attempts++; await connect(); };
            return provider;
        };
        const form = async (config: ConnectionConfig, testFirst: boolean, template = false) => {
            ConnectionFormPanel.createOrShow(extensionUri, manager, i18n, config, template);
            const panel = ConnectionFormPanel.currentPanel!['_panel'];
            const closed = new Promise<void>(resolve => panel.onDidDispose(() => resolve()));
            const view = panel.webview;
            const nonce = view.html.match(/<script nonce="([^"]+)"/)?.[1];
            assert.ok(nonce);
            const probe = `<script nonce="${nonce}">
                window.addEventListener('load', () => {
                    const save = document.getElementById('saveBtn');
                    if (!${testFirst}) { save.click(); return; }
                    window.addEventListener('message', ({data}) => {
                        if (data.command !== 'testing' || data.status) { return; }
                        const note = document.getElementById('testMessage');
                        if (!note.hidden && note.textContent && note.classList.contains('${config.port === testPort('postgres') ? 'success' : 'failure'}')) {
                            save.click();
                        }
                    });
                    document.getElementById('testBtn').click();
                });
            </script>`;
            view.html = view.html.replace('</body>', probe + '</body>');
            await closed;
        };
        try {
            const server = createServer();
            await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
            const address = server.address();
            await new Promise<void>(resolve => server.close(() => resolve()));
            assert.ok(address && typeof address !== 'string');
            const offline: ConnectionConfig = {
                id: '', name: 'Offline fixture', type: 'postgres', host: '127.0.0.1',
                port: address.port, database: 'mydb', username
            };
            await form(offline, false, true);
            const [stored] = manager.getAllConnections();
            assert.equal(stored.config.port, address.port);
            assert.equal(attempts, 0);
            await form(stored.config, true);
            assert.equal(attempts, 1);
            assert.equal(manager.getAllConnections().length, 1);
            const live = { ...offline, id: 'live', name: 'Docker fixture', port: testPort('postgres'), password };
            await manager.addConnection(live);
            await form(manager.getConnection(live.id)!.config, false);
            assert.equal(attempts, 1);
            await form(manager.getConnection(live.id)!.config, true);
            assert.equal(attempts, 2);
            assert.equal(manager.getAllConnections().length, 2);
            assert.equal(manager.getActiveConnection(), null);
        } finally { manager.dispose(); }
    });
});
