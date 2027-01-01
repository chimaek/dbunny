const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const vscode = require('vscode');

const root = process.env.DBUNNY_SAMPLE_RUN;
const phase = process.env.DBUNNY_SAMPLE_PHASE;
const filename = 'dbunny-sample.sqlite';
const expectedTotals = [
    { customer: '달토끼', order_count: 2, total_krw: 19000 },
    { customer: '별토끼', order_count: 2, total_krw: 17000 },
    { customer: '구름토끼', order_count: 0, total_krw: 0 }
];
const writeQuery = 'CREATE TABLE saved_sample AS SELECT 42 AS value';
const savedQuery = 'SELECT value FROM saved_sample';
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function activateInstalledExtension(extension) {
    assert.ok(extension && !extension.isActive, 'Use a clean isolated extension activation');
    const entry = path.resolve(extension.extensionPath, extension.packageJSON.main);
    const original = Module._load;
    let context;
    let api;
    Module._load = function (request, parent, isMain) {
        const loaded = original.call(this, request, parent, isMain);
        if (request === 'vscode' && parent?.filename && path.relative(parent.filename, entry) === '') {
            api = loaded;
        }
        if (typeof request !== 'string' || !path.isAbsolute(request) || path.relative(request, entry) !== '') {
            return loaded;
        }
        return { ...loaded, activate: async ctx => { context = ctx; return loaded.activate(ctx); } };
    };
    try { await extension.activate(); }
    finally { Module._load = original; }
    assert.ok(context && api, 'Expected the actual installed extension context and API');
    return { context, api };
}

async function readResultRows(panel, expected) {
    const html = panel.webview.html;
    const data = html.match(/const resultData = (.+);/);
    assert.ok(data, 'Query must produce a result table');
    assert.deepEqual(JSON.parse(data[1]).rows, expected);
    const nonce = html.match(/<script nonce="([^"]+)"/)?.[1];
    assert.ok(nonce, 'Expected the result Webview script nonce');

    // Observe the rendered table in the isolated extension window.
    const observation = new Promise((resolve, reject) => {
        const listener = panel.webview.onDidReceiveMessage(message => {
            if (message.command !== 'sampleVerificationResult') { return; }
            listener.dispose();
            clearTimeout(timeout);
            resolve(message);
        });
        const timeout = setTimeout(() => {
            listener.dispose();
            reject(new Error('The result table did not render'));
        }, 15000);
    });
    const probe = `<script nonce="${nonce}">
        setTimeout(() => {
            const rows = document.querySelectorAll('#tableBody tr');
            const cells = [...rows].map(row => [...row.querySelectorAll('td[data-field]')]);
            vscode.postMessage({ command: 'sampleVerificationResult',
                rows: rows.length, values: cells.map(row => row.map(cell => cell.textContent.trim())),
                visible: cells.every(row => row.every(cell => {
                    const rect = cell.getBoundingClientRect();
                    return rect.width > 0 && rect.height > 0;
                })) });
        }, 200);
    </script>`;
    panel.webview.html = html.replace('</body>', probe + '</body>');
    const result = await observation;
    assert.equal(result.rows, expected.length);
    assert.deepEqual(result.values, expected.map(row => Object.values(row).map(String)));
    assert.ok(result.visible);
    return result;
}

async function run() {
    const extension = vscode.extensions.getExtension('chimaek.dbunny');
    assert.ok(extension);
    assert.equal(extension.packageJSON.version, process.env.DBUNNY_SAMPLE_VERSION);
    const installedRoot = await fs.promises.realpath(path.join(root, 'extensions'));
    const installedPath = await fs.promises.realpath(extension.extensionPath);
    assert.equal(path.dirname(installedPath), installedRoot);
    const startQuery = fs.readFileSync(path.join(installedPath, 'resources', 'samples', 'orders.sql'), 'utf8').trim();
    assert.match(startQuery, /LEFT JOIN orders/);

    const { context, api } = await activateInstalledExtension(extension);
    const connections = () => context.globalState.get('dbunny.connections', []);
    const history = () => context.globalState.get('dbunny.queryHistory', []);
    const userFile = path.join(root, 'workspace-' + phase, filename);
    const previous = phase === 'reopen' ? JSON.parse(fs.readFileSync(path.join(root, 'first.json'), 'utf8')) : undefined;
    const SQL = await require(path.join(extension.extensionPath, 'node_modules', 'sql.js'))();
    const userDatabase = new SQL.Database();
    try {
        userDatabase.run('CREATE TABLE user_data AS SELECT 73 AS value');
        fs.writeFileSync(userFile, userDatabase.export(), { flag: 'wx' });
    } finally { userDatabase.close(); }
    const userHash = hash(userFile);

    if (previous) {
        assert.equal(connections().length, 1);
        assert.equal(connections()[0].id, previous.sampleId);
        assert.equal(connections()[0].database, previous.samplePath);
        assert.equal(hash(previous.samplePath), previous.sampleHash);
    } else {
        assert.equal(connections().length, 0);
    }

    const createdPanels = [];
    const progress = new Set();
    const executeCommand = api.commands.executeCommand;
    api.commands.executeCommand = async (command, ...args) => {
        const result = await executeCommand(command, ...args);
        if (command === 'setContext' && args[0].startsWith('dbunny.walkthrough.') && args[1] === true) {
            progress.add(args[0].slice('dbunny.walkthrough.'.length));
        }
        return result;
    };
    const createPanel = api.window.createWebviewPanel;
    api.window.createWebviewPanel = (type, ...args) => {
        const panel = createPanel(type, ...args);
        if (type === 'dbunnyQueryResult') { createdPanels.push(panel); }
        return panel;
    };
    const prior = new Set(vscode.workspace.textDocuments);
    try {
        if (!previous) {
            const observer = vscode.extensions.getExtension('dbunny-fixture.walkthrough-observer');
            assert.ok(observer && !observer.isActive);
            await vscode.commands.executeCommand('dbunny.openWalkthrough');
            const deadline = Date.now() + 10000;
            while (!observer.isActive && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            assert.ok(observer.isActive, 'Expected onWalkthrough:firstQuery');
            assert.equal(progress.size, 0);
            assert.equal(connections().length, 0);
            assert.equal(history().length, 0);
            assert.equal(createdPanels.length, 0);
            assert.ok(!vscode.workspace.textDocuments.some(doc => !prior.has(doc) && doc.languageId === 'sql'));
        }
        await Promise.all([
            vscode.commands.executeCommand('dbunny.openSampleDatabase'),
            vscode.commands.executeCommand('dbunny.openSampleDatabase')
        ]);
        assert.equal(connections().length, 1);
        const [sample] = connections();
        assert.equal(sample.type, 'sqlite');
        const storage = await fs.promises.realpath(context.globalStorageUri.fsPath);
        assert.equal(sample.database, path.join(storage, filename));
        assert.equal(fs.lstatSync(sample.database).isFile(), true);
        assert.notEqual(await fs.promises.realpath(userFile), sample.database);
        if (previous) {
            assert.equal(sample.id, previous.sampleId);
            assert.equal(sample.database, previous.samplePath);
        }

        await vscode.commands.executeCommand('dbunny.openSampleDatabase');
        assert.equal(connections().length, 1);
        assert.equal(connections()[0].id, sample.id);
        assert.equal(vscode.window.activeTextEditor?.document.getText(), startQuery);
        assert.deepEqual([...progress], ['sampleOpened']);
        const editor = vscode.window.activeTextEditor;
        if (!previous) {
            // Force the exact sample SQL to fail, then repair only this isolated database.
            const runSql = async (name, sql) => {
                const file = path.join(root, 'workspace-' + phase, name + '.sql');
                fs.writeFileSync(file, sql);
                await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
                await vscode.commands.executeCommand('dbunny.executeQuery');
                assert.ok(history().some(item => item.query === sql && item.status === 'success'));
            };
            await runSql('hide-orders', 'ALTER TABLE orders RENAME TO unavailable_orders');
            await vscode.window.showTextDocument(editor.document, vscode.ViewColumn.One);
            await vscode.commands.executeCommand('dbunny.executeQuery');
            assert.ok(history().some(item => item.query === startQuery && item.status === 'error'));
            assert.deepEqual([...progress], ['sampleOpened']);
            await runSql('restore-orders', 'ALTER TABLE unavailable_orders RENAME TO orders');
            await runSql('unrelated', 'SELECT 1 AS unrelated');
            await readResultRows(createdPanels[0], [{ unrelated: 1 }]);
            assert.deepEqual([...progress], ['sampleOpened']);
            await vscode.window.showTextDocument(editor.document, vscode.ViewColumn.One);
        }
        if (previous) {
            await vscode.commands.executeCommand('dbunny.executeQueryAtCursor', editor.document, 0, editor.document.lineCount - 1);
        } else {
            await vscode.commands.executeCommand('dbunny.executeQuery');
        }
        assert.ok(history().some(item => item.connectionId === sample.id &&
            item.query === startQuery && item.status === 'success' && item.rowCount === expectedTotals.length));
        assert.equal(createdPanels.length, 1);
        const panel = createdPanels[0];
        const deadline = Date.now() + 15000;
        while (!progress.has('resultsViewed') && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.deepEqual([...progress], ['sampleOpened', 'querySucceeded', 'resultsViewed']);
        const dom = await readResultRows(panel, expectedTotals);

        if (phase === 'first') {
            fs.writeFileSync(path.join(root, 'first-screen.json'), JSON.stringify({
                sql: startQuery, rows: dom.rows, values: dom.values, visible: dom.visible, connections: connections().length
            }, null, 2));
            if (process.env.DBUNNY_SAMPLE_OBSERVE === '1') {
                const deadline = Date.now() + 120000;
                while (!fs.existsSync(path.join(root, 'continue-view')) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
            }
        }

        const query = previous ? savedQuery : writeQuery;
        const sqlFile = path.join(root, 'workspace-' + phase, 'sample-check.sql');
        fs.writeFileSync(sqlFile, query);
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(sqlFile), { viewColumn: vscode.ViewColumn.One });
        await vscode.commands.executeCommand('dbunny.executeQuery');
        assert.ok(history().some(item => item.connectionId === sample.id && item.query === query && item.status === 'success'));
        if (previous) { await readResultRows(panel, [{ value: 42 }]); }

        await vscode.commands.executeCommand('dbunny.disconnect');
        assert.equal(hash(userFile), userHash);
        if (previous) { assert.equal(hash(previous.userFile), previous.userHash); }
        const sampleDb = new SQL.Database(fs.readFileSync(sample.database));
        try { assert.deepEqual(sampleDb.exec(savedQuery)[0].values, [[42]]); }
        finally { sampleDb.close(); }

        if (previous) {
            // Respond to the real command's modal only in this isolated test profile.
            const warn = api.window.showWarningMessage;
            let prompts = 0;
            api.window.showWarningMessage = async (message, options, action) => {
                assert.equal(options?.modal, true);
                assert.ok(message.includes(filename) && action);
                return ++prompts === 1 ? undefined : action;
            };
            try {
                const before = hash(sample.database);
                await vscode.commands.executeCommand('dbunny.resetSampleDatabase', { database: userFile, confirmed: true });
                assert.equal(prompts, 1);
                assert.equal(hash(sample.database), before);
                await vscode.commands.executeCommand('dbunny.resetSampleDatabase');
                assert.equal(prompts, 2);
                assert.equal(connections().length, 1);
                assert.equal(connections()[0].id, sample.id);
                assert.equal(vscode.window.activeTextEditor?.document.getText(), startQuery);
                await vscode.commands.executeCommand('dbunny.executeQuery');
                await readResultRows(panel, expectedTotals);
                await vscode.commands.executeCommand('dbunny.disconnect');
                const reset = new SQL.Database(fs.readFileSync(sample.database));
                try { assert.deepEqual(reset.exec("SELECT name FROM sqlite_master WHERE name='saved_sample'"), []); }
                finally { reset.close(); }
                assert.equal(hash(userFile), userHash);
                assert.equal(hash(previous.userFile), previous.userHash);
            } finally { api.window.showWarningMessage = warn; }
        }

        return {
            sampleId: sample.id, samplePath: sample.database, sampleHash: hash(sample.database), userFile, userHash,
            installedPath, connectionCount: connections().length, renderedSampleValues: dom.values,
            evidence: previous
                ? 'same path and ID, saved row 42, reset cancellation and confirmation, user files preserved'
                : 'fresh installation, one connection and three visible order totals including zero, user file preserved'
        };
    } finally {
        api.window.createWebviewPanel = createPanel;
        api.commands.executeCommand = executeCommand;
        await vscode.commands.executeCommand('dbunny.disconnect');
        for (const document of vscode.workspace.textDocuments.filter(doc => !prior.has(doc) &&
            !doc.isClosed && doc.isUntitled && doc.getText() === startQuery)) {
            await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One });
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
    }
}

exports.activate = async () => {
    const report = path.join(root, phase + '.json');
    try { fs.writeFileSync(report, JSON.stringify({ passed: true, ...await run() }, null, 2)); }
    catch (error) { fs.writeFileSync(report, JSON.stringify({ passed: false, error: error.stack })); }
    finally { await vscode.commands.executeCommand('workbench.action.quit'); }
};
