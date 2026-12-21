import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../../managers/connectionManager';
import { SQLiteProvider } from '../../providers/sqliteProvider';
import type { ConnectionConfig } from '../../types/database';
import { getOrCreateDemoConnection } from '../../utils/demoDatabase';

const sqlite = (id: string, database: string): ConnectionConfig => ({
    id, name: id, type: 'sqlite', host: '', port: 0, username: '', database
});

async function createDatabase(config: ConnectionConfig): Promise<void> {
    const provider = new SQLiteProvider(config);
    try {
        await provider.connect();
        await provider.executeQuery('CREATE TABLE original_data (value INTEGER)');
        await provider.executeQuery('INSERT INTO original_data VALUES (7)');
    } finally {
        await provider.disconnect();
    }
}

suite('Sample SQLite storage', () => {
    let root: string;
    let storage: string;
    let state: Map<string, unknown>;
    let context: vscode.ExtensionContext;
    let manager: ConnectionManager;

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'dbunny-sample-test-'));
        storage = path.join(root, 'extension-storage');
        state = new Map();
        const secrets = new Map<string, string>();
        context = {
            extensionPath: path.resolve(__dirname, '../../..'),
            globalStorageUri: vscode.Uri.file(storage),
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
    });

    teardown(async () => {
        try {
            await manager.disconnect();
        } finally {
            manager.dispose();
            const target = path.resolve(root);
            assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
            assert.ok(path.basename(target).startsWith('dbunny-sample-test-'));
            fs.rmSync(target, { recursive: true, force: true });
        }
    });

    test('reuses its sample connection and data without touching user databases or existing temporary files', async () => {
        const user = sqlite('dbunny-sample-sqlite', path.join(root, 'user.sqlite'));
        await createDatabase(user);
        const userBytes = fs.readFileSync(user.database!);
        await manager.addConnection(user);
        await manager.connect(user.id);

        const sample = await getOrCreateDemoConnection(manager, 'Sample SQLite');
        assert.equal(sample.database, path.join(await fs.promises.realpath(storage), 'dbunny-sample.sqlite'));
        assert.notEqual(sample.id, user.id);
        // A file left at the previous fixed .tmp path must never be replaced or removed.
        const previousTemporaryFile = sample.database + '.tmp';
        fs.copyFileSync(user.database!, previousTemporaryFile);

        await manager.connect(sample.id);
        assert.deepEqual((await manager.executeQuery('SELECT 1 AS value')).rows, [{ value: 1 }]);
        await manager.executeQuery('CREATE TABLE saved_sample (value INTEGER)');
        await manager.executeQuery('INSERT INTO saved_sample VALUES (42)');
        const reused = await getOrCreateDemoConnection(manager, 'Sample SQLite');
        assert.equal(reused.id, sample.id);
        assert.equal(manager.getAllConnections().length, 2);
        await manager.disconnect();
        const alias = path.join(root, 'storage-alias');
        fs.symlinkSync(storage, alias, process.platform === 'win32' ? 'junction' : 'dir');
        await manager.updateConnection({ ...sample, database: path.join(alias, 'dbunny-sample.sqlite') });
        assert.equal((await getOrCreateDemoConnection(manager, 'Sample SQLite')).id, sample.id);
        manager.dispose();

        manager = new ConnectionManager(context);
        assert.equal((await getOrCreateDemoConnection(manager, 'Sample SQLite')).id, sample.id);
        await manager.connect(sample.id);
        assert.deepEqual((await manager.executeQuery('SELECT value FROM saved_sample')).rows, [{ value: 42 }]);
        await manager.disconnect();
        assert.deepEqual(fs.readFileSync(user.database!), userBytes);
        assert.deepEqual(fs.readFileSync(previousTemporaryFile), userBytes);
        assert.equal(manager.getAllConnections().length, 2);
    });

    test('leaves a pre-existing ordinary SQLite database at the sample filename intact', async () => {
        fs.mkdirSync(storage);
        const filename = path.join(storage, 'dbunny-sample.sqlite');
        await createDatabase(sqlite('ordinary', filename));
        const before = fs.readFileSync(filename);
        await assert.rejects(getOrCreateDemoConnection(manager, 'Sample SQLite'), /Invalid sample database file/);
        assert.deepEqual(fs.readFileSync(filename), before);
        assert.equal(manager.getAllConnections().length, 0);
    });
});

suite('Sample SQLite command', () => {
    test('opens one starting query for concurrent requests and shows a query result tab', async () => {
        const extension = vscode.extensions.getExtension('chimaek.dbunny');
        assert.ok(extension);
        await extension.activate();
        const contribution = extension.packageJSON.contributes.commands.find(
            (command: { command: string }) => command.command === 'dbunny.openSampleDatabase'
        );
        assert.equal(contribution?.title, 'Open Sample SQLite Database');

        const resultTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
            .filter(tab => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('dbunnyQueryResult'));
        const previousResults = new Set(resultTabs());
        const previous = new Set(vscode.workspace.textDocuments);
        let query: vscode.TextDocument | undefined;
        try {
            await Promise.all([
                vscode.commands.executeCommand('dbunny.openSampleDatabase'),
                vscode.commands.executeCommand('dbunny.openSampleDatabase')
            ]);
            query = vscode.window.activeTextEditor?.document;
            assert.equal(query?.languageId, 'sql');
            assert.equal(query?.getText(), 'SELECT 1;');
            assert.equal(vscode.workspace.textDocuments.filter(doc => !previous.has(doc) &&
                doc.isUntitled && doc.getText() === 'SELECT 1;').length, 1);

            await vscode.commands.executeCommand('dbunny.executeQuery');
            assert.ok(resultTabs().length > 0);
        } finally {
            const openedResults = resultTabs().filter(tab => !previousResults.has(tab));
            if (openedResults.length) { await vscode.window.tabGroups.close(openedResults); }
            await vscode.commands.executeCommand('dbunny.disconnect');
            if (query && !previous.has(query) && !query.isClosed) {
                await vscode.window.showTextDocument(query);
                await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
            }
        }
    });
});
