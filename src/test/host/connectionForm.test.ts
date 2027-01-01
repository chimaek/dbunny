import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../../managers/connectionManager';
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
});
