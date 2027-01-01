import * as vscode from 'vscode';
import { ConnectionManager } from '../managers/connectionManager';
import { ConnectionTreeProvider, ConnectionTreeItem } from '../views/connectionTreeView';
import { QueryHistoryProvider } from '../views/queryHistoryView';
import { SavedQueriesProvider, SavedQueryTreeItem } from '../views/savedQueriesView';
import { I18n } from '../utils/i18n';
import { ConnectionFormPanel } from '../webview/ConnectionFormPanel';
import { QueryResultPanel } from '../webview/QueryResultPanel';
import { TableEditorPanel } from '../webview/TableEditorPanel';
import { ERDPanel } from '../webview/ERDPanel';
import { SchemaComparePanel, TableCompareInfo } from '../webview/SchemaComparePanel';
import { MockDataPanel } from '../webview/MockDataPanel';
import { MigrationPanel } from '../webview/MigrationPanel';
import { MonitoringPanel } from '../webview/MonitoringPanel';
import { QueryTabPanel } from '../webview/QueryTabPanel';
import { TableERDInfo, ConnectionConfig, QueryResult } from '../types/database';
import { SqlCodeLensProvider } from '../providers/sqlCodeLensProvider';
import { format } from 'sql-formatter';
import { exportToJson, validateImportData, toConnectionConfig } from '../utils/connectionShare';
import { DataImportPanel } from '../webview/DataImportPanel';
import { exportSingleSheet, fetchAndExportTables } from '../utils/dataExport';
import { RowInsertPanel } from '../webview/RowInsertPanel';
import { StatisticsPanel } from '../webview/StatisticsPanel';
import { ChartPanel } from '../webview/ChartPanel';
import { DiffPanel } from '../webview/DiffPanel';
import { RoutinePanel } from '../webview/RoutinePanel';
import { getOrCreateDemoConnection, readDemoQuery } from '../utils/demoDatabase';

/**
 * Register all commands
 */
export function registerCommands(
    context: vscode.ExtensionContext,
    connectionManager: ConnectionManager,
    connectionTreeProvider: ConnectionTreeProvider,
    queryHistoryProvider: QueryHistoryProvider,
    savedQueriesProvider: SavedQueriesProvider,
    i18n: I18n
): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.openWalkthrough', () =>
            vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#firstQuery`)
        )
    );

    // Add Connection (Webview)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.addConnection', () => {
            ConnectionFormPanel.createOrShow(
                context.extensionUri,
                connectionManager,
                i18n
            );
        })
    );

    // Open Sample SQLite Database
    let openingSample: Promise<void> | undefined;
    let walkthroughSample: { id: string; database?: string; sql: string } | undefined;
    const normalizeSql = (sql: string) => sql.trim().replace(/\r\n/g, '\n');
    const openSample = async (reset: boolean) => {
        if (reset) {
            const confirm = i18n.t('messages.resetSampleDatabase');
            const choice = await vscode.window.showWarningMessage(
                i18n.t('messages.resetSampleWarning'), { modal: true }, confirm
            );
            if (choice !== confirm) { return; }
        }
        let sample: ConnectionConfig;
        let content: string;
        try {
            content = (await readDemoQuery(context.extensionPath)).trim();
            sample = await getOrCreateDemoConnection(connectionManager, i18n.t('messages.sampleDatabaseName'), reset);
        } catch {
            void vscode.window.showErrorMessage(i18n.t('messages.sampleDatabaseFailed'));
            return;
        }
        try {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: i18n.t('messages.connecting') },
                () => connectionManager.connect(sample.id)
            );
            connectionTreeProvider.refresh();
            const document = await vscode.workspace.openTextDocument({ language: 'sql', content });
            await vscode.window.showTextDocument(document);
            walkthroughSample = { id: sample.id, database: sample.database, sql: normalizeSql(content) };
            await vscode.commands.executeCommand('setContext', 'dbunny.walkthrough.sampleOpened', true);
        } catch (error) {
            connectionManager.diagnostics.showFailure(error);
        }
    };
    const showSample = (reset: boolean) => {
        openingSample ??= openSample(reset).finally(() => { openingSample = undefined; });
        return openingSample;
    };
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.openSampleDatabase', () => showSample(false)),
        vscode.commands.registerCommand('dbunny.resetSampleDatabase', () => showSample(true))
    );

    // Edit Connection (Webview)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.editConnection', (item: ConnectionTreeItem) => {
            if (!item?.connectionId) {return;}

            const connection = connectionManager.getConnection(item.connectionId);
            if (!connection) {return;}

            ConnectionFormPanel.createOrShow(
                context.extensionUri,
                connectionManager,
                i18n,
                connection.config
            );
        })
    );

    // Delete Connection
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.deleteConnection', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId) {return;}

            const connection = connectionManager.getConnection(item.connectionId);
            if (!connection) {return;}

            const confirm = await vscode.window.showWarningMessage(
                i18n.t('messages.deleteConfirm', { name: connection.config.name }),
                { modal: true },
                i18n.t('common.delete')
            );

            if (confirm) {
                try {
                    await connectionManager.deleteConnection(item.connectionId);
                    connectionTreeProvider.refresh();
                    vscode.window.showInformationMessage(
                        i18n.t('messages.connectionDeleted', { name: connection.config.name })
                    );
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Unknown error';
                    vscode.window.showErrorMessage(
                        i18n.t('messages.connectionDeleteFailed', { error: message })
                    );
                }
            }
        })
    );

    // Connect
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.connect', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId) {return;}

            try {
                await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: i18n.t('messages.connecting'),
                        cancellable: false
                    },
                    async () => {
                        await connectionManager.connect(item.connectionId!);
                    }
                );
                connectionTreeProvider.refresh();
                vscode.window.showInformationMessage(
                    i18n.t('messages.connected', { name: item.label })
                );
            } catch (error) {
                connectionManager.diagnostics.showFailure(error);
            }
        })
    );

    // Disconnect
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.disconnect', async () => {
            try {
                await connectionManager.disconnect();
                connectionTreeProvider.refresh();
                vscode.window.showInformationMessage(i18n.t('messages.disconnected'));
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(
                    i18n.t('messages.disconnectFailed', { error: message })
                );
            }
        })
    );

    // Refresh
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.refreshConnection', () => {
            connectionTreeProvider.refresh();
        })
    );

    // Both the editor shortcut and CodeLens can run the sample. A partial selection must not count.
    const showQueryResults = (panel: QueryResultPanel, config: ConnectionConfig, query: string, result: QueryResult) => {
        const isSample = walkthroughSample?.id === config.id && walkthroughSample.database === config.database
            && walkthroughSample.sql === normalizeSql(query);
        if (isSample) {
            void vscode.commands.executeCommand('setContext', 'dbunny.walkthrough.querySucceeded', true);
        }
        panel.updateResults(query, result, isSample);
    };

    // Execute Query (with Webview Result)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.executeQuery', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showWarningMessage(i18n.t('messages.noEditor'));
                return;
            }

            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const query = editor.document.getText(editor.selection.isEmpty ? undefined : editor.selection);
            if (!query.trim()) {
                vscode.window.showWarningMessage(i18n.t('messages.noQuery'));
                return;
            }

            // Create or show result panel
            const resultPanel = QueryResultPanel.createOrShow(context.extensionUri, i18n);
            resultPanel.showLoading(query);

            try {
                const result = await connectionManager.executeQuery(query);

                // Add to history
                await queryHistoryProvider.addQuery({
                    query,
                    connectionId: activeConnection.config.id,
                    connectionName: activeConnection.config.name,
                    executedAt: new Date(),
                    executionTime: result.executionTime,
                    rowCount: result.rowCount,
                    status: 'success'
                });

                showQueryResults(resultPanel, activeConnection.config, query, result);

            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';

                // Add to history as error
                await queryHistoryProvider.addQuery({
                    query,
                    connectionId: activeConnection.config.id,
                    connectionName: activeConnection.config.name,
                    executedAt: new Date(),
                    executionTime: 0,
                    rowCount: 0,
                    status: 'error',
                    error: message
                });

                // Show error in webview
                resultPanel.showError(query, message);
            }
        })
    );

    // New Query
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.newQuery', async (item?: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            const dbType = activeConnection?.config.type || 'sql';

            // 트리뷰에서 데이터베이스를 선택했으면 해당 DB를 활성 컨텍스트로 설정
            if (item?.databaseName) {
                connectionManager.setSelectedDatabase(item.databaseName);
            }

            let language = 'sql';
            let content = '-- DBunny Query\n-- SELECT * FROM table_name;\n\n';

            switch (dbType) {
                case 'redis':
                    language = 'plaintext';
                    content = `# Redis Commands
# Key-Value: GET key, SET key value, DEL key
# Hash: HGET key field, HSET key field value, HGETALL key
# List: LPUSH key value, RPUSH key value, LRANGE key 0 -1
# Set: SADD key value, SMEMBERS key, SCARD key
# Sorted Set: ZADD key score value, ZRANGE key 0 -1
# Other: KEYS *, SCAN 0, TTL key, EXPIRE key seconds
# Database: SELECT 0 (switch to db 0-15)

KEYS *
`;
                    break;
                case 'mongodb':
                    language = 'javascript';
                    content = `// MongoDB Query (JSON format)
// Find: db.collection.find({ field: "value" })
// Insert: db.collection.insertOne({ field: "value" })
// Update: db.collection.updateOne({ _id: id }, { $set: { field: "value" } })
// Delete: db.collection.deleteOne({ _id: id })

db.collectionName.find({})
`;
                    break;
                case 'mysql':
                    content = '-- MySQL Query\n-- SELECT * FROM table_name;\n-- SHOW DATABASES;\n-- SHOW TABLES;\n\n';
                    break;
                case 'postgres':
                    content = '-- PostgreSQL Query\n-- SELECT * FROM table_name;\n-- \\dt (list tables)\n-- \\d table_name (describe table)\n\n';
                    break;
                case 'sqlite':
                    content = '-- SQLite Query\n-- SELECT * FROM table_name;\n-- .tables (list tables)\n-- PRAGMA table_info(table_name);\n\n';
                    break;
            }

            const doc = await vscode.workspace.openTextDocument({
                language,
                content
            });
            await vscode.window.showTextDocument(doc);
        })
    );

    // Copy Query
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.copyQuery', async (query: string) => {
            await vscode.env.clipboard.writeText(query);
            vscode.window.showInformationMessage(i18n.t('messages.queryCopied'));
        })
    );

    // Export Data (Excel)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.exportData', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('dataExport.notSupported'));
                return;
            }

            try {
                const itemType = item?.itemType;

                if (itemType === 'table') {
                    // 단일 테이블 내보내기
                    const tableName = item.label?.toString() || '';
                    const databaseName = item.databaseName || activeConnection.config.database || '';

                    const uri = await vscode.window.showSaveDialog({
                        defaultUri: vscode.Uri.file(`${tableName}.xlsx`),
                        filters: { 'Excel': ['xlsx'] },
                    });
                    if (!uri) { return; }

                    const quote = dbType === 'mysql' ? '`' : '"';
                    const escaped = dbType === 'mysql'
                        ? tableName.replace(/`/g, '``')
                        : tableName.replace(/"/g, '""');
                    const data = await activeConnection.executeQuery(
                        `SELECT * FROM ${quote}${escaped}${quote}`, databaseName
                    );
                    const schema = await activeConnection.getTableSchema(tableName, databaseName);
                    const buf = exportSingleSheet(data, tableName, schema);

                    await vscode.workspace.fs.writeFile(uri, buf);
                    vscode.window.showInformationMessage(
                        i18n.t('dataExport.exported', { path: uri.fsPath })
                    );

                } else if (itemType === 'database') {
                    // 멀티시트 — 데이터베이스 내 모든 테이블
                    const databaseName = item.databaseName || item.label?.toString() || '';
                    const tables = await activeConnection.getTables(databaseName);

                    if (tables.length === 0) {
                        vscode.window.showWarningMessage(i18n.t('dataExport.noTables'));
                        return;
                    }

                    const uri = await vscode.window.showSaveDialog({
                        defaultUri: vscode.Uri.file(`${databaseName}.xlsx`),
                        filters: { 'Excel': ['xlsx'] },
                    });
                    if (!uri) { return; }

                    const tableList = tables.map(t => ({ tableName: t, database: databaseName }));
                    const buf = await fetchAndExportTables(
                        tableList,
                        (sql, db) => activeConnection.executeQuery(sql, db),
                        (table, db) => activeConnection.getTableSchema(table, db),
                        true,
                        dbType,
                    );

                    await vscode.workspace.fs.writeFile(uri, buf);
                    vscode.window.showInformationMessage(
                        i18n.t('dataExport.exportedMulti', { count: tables.length, path: uri.fsPath })
                    );

                } else {
                    vscode.window.showWarningMessage(i18n.t('dataExport.selectTarget'));
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(
                    i18n.t('dataExport.failed', { error: message })
                );
            }
        })
    );

    // Insert Row Form
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.insertRow', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('rowInsert.notSupported'));
                return;
            }

            if (activeConnection.config.readOnly) {
                vscode.window.showWarningMessage(
                    i18n.t('readOnly.blocked', { keyword: 'INSERT', name: activeConnection.config.name })
                );
                return;
            }

            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            const databaseName = item?.databaseName || activeConnection.config.database || '';

            try {
                const columns = await activeConnection.getTableSchema(tableName, databaseName);

                // FK 정보 조회
                let foreignKeys = activeConnection.getForeignKeys
                    ? await activeConnection.getForeignKeys(tableName, databaseName)
                    : [];
                // 안전하게 빈 배열 처리
                if (!foreignKeys) { foreignKeys = []; }

                // FK 참조 값 조회 (각 FK 컬럼의 참조 테이블에서 값 가져오기)
                const fkValues: Record<string, { value: unknown; label: string }[]> = {};
                for (const fk of foreignKeys) {
                    try {
                        const quoteChar = dbType === 'mysql' ? '`' : '"';
                        const escapedTable = dbType === 'mysql'
                            ? fk.referencedTable.replace(/`/g, '``')
                            : fk.referencedTable.replace(/"/g, '""');
                        const escapedCol = dbType === 'mysql'
                            ? fk.referencedColumn.replace(/`/g, '``')
                            : fk.referencedColumn.replace(/"/g, '""');

                        const result = await activeConnection.executeQuery(
                            `SELECT DISTINCT ${quoteChar}${escapedCol}${quoteChar} FROM ${quoteChar}${escapedTable}${quoteChar} ORDER BY ${quoteChar}${escapedCol}${quoteChar} LIMIT 200`,
                            databaseName
                        );
                        fkValues[fk.columnName] = result.rows.map(row => {
                            const val = row[fk.referencedColumn] ?? row[Object.keys(row)[0]];
                            return { value: val, label: `${val} (${fk.referencedTable})` };
                        });
                    } catch {
                        fkValues[fk.columnName] = [];
                    }
                }

                await RowInsertPanel.createOrShow(
                    context.extensionUri,
                    connectionManager,
                    i18n,
                    tableName,
                    databaseName,
                    columns,
                    foreignKeys,
                    fkValues,
                    dbType,
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(
                    i18n.t('rowInsert.loadFailed', { error: message })
                );
            }
        })
    );

    // Show Table Statistics
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.showStatistics', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('statistics.notSupported'));
                return;
            }

            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            const databaseName = item?.databaseName || activeConnection.config.database || '';

            await StatisticsPanel.createOrShow(
                context.extensionUri,
                connectionManager,
                i18n,
                tableName,
                databaseName,
                dbType,
            );
        })
    );

    // Show Chart
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.showChart', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('chart.notSupported'));
                return;
            }

            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            const databaseName = item?.databaseName || activeConnection.config.database || '';

            try {
                const quote = dbType === 'mysql' ? '`' : '"';
                const escaped = dbType === 'mysql'
                    ? tableName.replace(/`/g, '``')
                    : tableName.replace(/"/g, '""');
                const result = await activeConnection.executeQuery(
                    `SELECT * FROM ${quote}${escaped}${quote}`, databaseName
                );

                await ChartPanel.createOrShow(
                    context.extensionUri,
                    connectionManager,
                    i18n,
                    result,
                    tableName,
                    databaseName,
                    dbType,
                );
            } catch (error) {
                const msg = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('chart.loadFailed', { error: msg }));
            }
        })
    );

    // Edit Table Data
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.editTableData', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            // Get table name from tree item
            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            // Get database name from tree item (not from connection config!)
            const databaseName = item?.databaseName || activeConnection.config.database || '';

            await TableEditorPanel.createOrShow(
                context.extensionUri,
                connectionManager,
                i18n,
                tableName,
                databaseName
            );
        })
    );

    // View Key/Document Data (for NoSQL databases)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.viewKeyData', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const keyName = item?.label?.toString() || '';
            if (!keyName) {
                vscode.window.showWarningMessage('No key selected');
                return;
            }

            const dbType = activeConnection.config.type;
            const resultPanel = QueryResultPanel.createOrShow(context.extensionUri, i18n);
            resultPanel.showLoading(keyName);

            try {
                let query = '';
                if (dbType === 'redis') {
                    // For Redis, first get the key type to use appropriate command
                    const typeResult = await activeConnection.executeQuery(`TYPE ${keyName}`);
                    const keyType = (typeResult.rows[0]?.value as string)?.toLowerCase() || 'string';

                    switch (keyType) {
                        case 'string':
                            query = `GET ${keyName}`;
                            break;
                        case 'hash':
                            query = `HGETALL ${keyName}`;
                            break;
                        case 'list':
                            query = `LRANGE ${keyName} 0 -1`;
                            break;
                        case 'set':
                            query = `SMEMBERS ${keyName}`;
                            break;
                        case 'zset':
                            query = `ZRANGE ${keyName} 0 -1 WITHSCORES`;
                            break;
                        case 'none':
                            throw new Error(`Key "${keyName}" does not exist`);
                        default:
                            query = `GET ${keyName}`;
                    }
                } else if (dbType === 'mongodb') {
                    // For MongoDB, query the collection
                    query = `db.${keyName}.find({}).limit(50)`;
                }

                const result = await activeConnection.executeQuery(query, item.databaseName);
                resultPanel.updateResults(query, result);

            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                resultPanel.showError(keyName, message);
            }
        })
    );

    // Clear Query History
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.clearHistory', async () => {
            const confirm = await vscode.window.showWarningMessage(
                'Clear all query history?',
                { modal: true },
                'Clear'
            );
            if (confirm === 'Clear') {
                await queryHistoryProvider.clearHistory();
                vscode.window.showInformationMessage('Query history cleared');
            }
        })
    );

    // Execute Query at Cursor (for CodeLens)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.executeQueryAtCursor', async (
            document: vscode.TextDocument,
            startLine: number,
            endLine: number
        ) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            // Extract query from the specified lines
            const lines: string[] = [];
            for (let i = startLine; i <= endLine; i++) {
                lines.push(document.lineAt(i).text);
            }
            const query = lines.join('\n').trim();

            if (!query) {
                vscode.window.showWarningMessage(i18n.t('messages.noQuery'));
                return;
            }

            const resultPanel = QueryResultPanel.createOrShow(context.extensionUri, i18n);
            resultPanel.showLoading(query);

            try {
                const result = await connectionManager.executeQuery(query);

                await queryHistoryProvider.addQuery({
                    query,
                    connectionId: activeConnection.config.id,
                    connectionName: activeConnection.config.name,
                    executedAt: new Date(),
                    executionTime: result.executionTime,
                    rowCount: result.rowCount,
                    status: 'success'
                });

                showQueryResults(resultPanel, activeConnection.config, query, result);
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';

                await queryHistoryProvider.addQuery({
                    query,
                    connectionId: activeConnection.config.id,
                    connectionName: activeConnection.config.name,
                    executedAt: new Date(),
                    executionTime: 0,
                    rowCount: 0,
                    status: 'error',
                    error: message
                });

                resultPanel.showError(query, message);
            }
        })
    );

    // Register SQL CodeLens provider
    const codeLensProvider = new SqlCodeLensProvider();
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider(
            [
                { language: 'sql' },
                { language: 'plpgsql' },
                { language: 'mysql' },
                { pattern: '**/*.sql' }
            ],
            codeLensProvider
        )
    );

    // Save Query Bookmark
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.saveQueryBookmark', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showWarningMessage(i18n.t('messages.noEditor'));
                return;
            }

            const query = editor.document.getText(editor.selection.isEmpty ? undefined : editor.selection);
            if (!query.trim()) {
                vscode.window.showWarningMessage(i18n.t('messages.noQuery'));
                return;
            }

            const name = await vscode.window.showInputBox({
                prompt: i18n.t('savedQueries.enterName'),
                placeHolder: i18n.t('savedQueries.namePlaceholder')
            });

            if (!name) {return;}

            const description = await vscode.window.showInputBox({
                prompt: i18n.t('savedQueries.enterDescription'),
                placeHolder: i18n.t('savedQueries.descriptionPlaceholder')
            });

            const categories = savedQueriesProvider.getCategories();
            let category: string | undefined;

            if (categories.length > 0) {
                const selected = await vscode.window.showQuickPick(
                    [...categories, '+ ' + i18n.t('savedQueries.newCategory')],
                    { placeHolder: i18n.t('savedQueries.selectCategory') }
                );

                if (selected?.startsWith('+ ')) {
                    category = await vscode.window.showInputBox({
                        prompt: i18n.t('savedQueries.enterCategory'),
                        placeHolder: i18n.t('savedQueries.categoryPlaceholder')
                    });
                } else {
                    category = selected;
                }
            } else {
                category = await vscode.window.showInputBox({
                    prompt: i18n.t('savedQueries.enterCategory'),
                    placeHolder: i18n.t('savedQueries.categoryPlaceholder')
                });
            }

            const activeConnection = connectionManager.getActiveConnection();

            await savedQueriesProvider.saveQuery({
                name,
                query: query.trim(),
                description,
                category,
                databaseType: activeConnection?.config.type
            });

            vscode.window.showInformationMessage(i18n.t('savedQueries.saved', { name }));
        })
    );

    // Load Saved Query
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.loadSavedQuery', async (savedQuery: { query: string; name: string }) => {
            const doc = await vscode.workspace.openTextDocument({
                language: 'sql',
                content: savedQuery.query
            });
            await vscode.window.showTextDocument(doc);
        })
    );

    // Edit Saved Query
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.editSavedQuery', async (item: SavedQueryTreeItem) => {
            if (!item?.savedQuery) {return;}

            const savedQuery = item.savedQuery;

            const name = await vscode.window.showInputBox({
                prompt: i18n.t('savedQueries.enterName'),
                value: savedQuery.name
            });

            if (!name) {return;}

            const description = await vscode.window.showInputBox({
                prompt: i18n.t('savedQueries.enterDescription'),
                value: savedQuery.description || ''
            });

            const category = await vscode.window.showInputBox({
                prompt: i18n.t('savedQueries.enterCategory'),
                value: savedQuery.category || ''
            });

            await savedQueriesProvider.updateQuery(savedQuery.id, {
                name,
                description,
                category
            });

            vscode.window.showInformationMessage(i18n.t('savedQueries.updated', { name }));
        })
    );

    // Delete Saved Query
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.deleteSavedQuery', async (item: SavedQueryTreeItem) => {
            if (!item?.savedQuery) {return;}

            const confirm = await vscode.window.showWarningMessage(
                i18n.t('savedQueries.deleteConfirm', { name: item.savedQuery.name }),
                { modal: true },
                i18n.t('common.delete')
            );

            if (confirm) {
                await savedQueriesProvider.deleteQuery(item.savedQuery.id);
                vscode.window.showInformationMessage(
                    i18n.t('savedQueries.deleted', { name: item.savedQuery.name })
                );
            }
        })
    );

    // Clear All Saved Queries
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.clearSavedQueries', async () => {
            const confirm = await vscode.window.showWarningMessage(
                i18n.t('savedQueries.clearConfirm'),
                { modal: true },
                i18n.t('common.delete')
            );

            if (confirm) {
                const queries = savedQueriesProvider.getAllQueries();
                for (const query of queries) {
                    await savedQueriesProvider.deleteQuery(query.id);
                }
                vscode.window.showInformationMessage(i18n.t('savedQueries.cleared'));
            }
        })
    );

    // Format SQL
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.formatSQL', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showWarningMessage(i18n.t('messages.noEditor'));
                return;
            }

            const document = editor.document;
            const selection = editor.selection;
            const text = selection.isEmpty
                ? document.getText()
                : document.getText(selection);

            if (!text.trim()) {
                vscode.window.showWarningMessage(i18n.t('messages.noQuery'));
                return;
            }

            try {
                const activeConnection = connectionManager.getActiveConnection();
                let language: 'sql' | 'mysql' | 'postgresql' | 'sqlite' = 'sql';

                switch (activeConnection?.config.type) {
                    case 'mysql':
                        language = 'mysql';
                        break;
                    case 'postgres':
                        language = 'postgresql';
                        break;
                    case 'sqlite':
                        language = 'sqlite';
                        break;
                }

                const formatted = format(text, {
                    language,
                    tabWidth: 2,
                    keywordCase: 'upper',
                    linesBetweenQueries: 2
                });

                await editor.edit(editBuilder => {
                    if (selection.isEmpty) {
                        const fullRange = new vscode.Range(
                            document.positionAt(0),
                            document.positionAt(document.getText().length)
                        );
                        editBuilder.replace(fullRange, formatted);
                    } else {
                        editBuilder.replace(selection, formatted);
                    }
                });

                vscode.window.showInformationMessage(i18n.t('messages.queryFormatted'));
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('messages.formatFailed', { error: message }));
            }
        })
    );

    // Copy Table Schema (CREATE TABLE)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.copyTableSchema', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            // Get database name from tree item
            const databaseName = item?.databaseName || activeConnection.config.database || '';

            try {
                let createStatement: string;

                if (activeConnection.getCreateTableStatement) {
                    createStatement = await activeConnection.getCreateTableStatement(tableName, databaseName);
                } else {
                    // Fallback: generate from schema
                    const schema = await activeConnection.getTableSchema(tableName, databaseName);
                    const columns = schema.map(col => {
                        let def = `  ${col.name} ${col.type}`;
                        if (!col.nullable) {def += ' NOT NULL';}
                        if (col.defaultValue) {def += ` DEFAULT ${col.defaultValue}`;}
                        if (col.primaryKey) {def += ' PRIMARY KEY';}
                        return def;
                    });
                    createStatement = `CREATE TABLE ${tableName} (\n${columns.join(',\n')}\n);`;
                }

                await vscode.env.clipboard.writeText(createStatement);
                vscode.window.showInformationMessage(i18n.t('messages.schemaCopied', { table: tableName }));
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('messages.schemaCopyFailed', { error: message }));
            }
        })
    );

    // Explain Query (Show Execution Plan)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.explainQuery', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showWarningMessage(i18n.t('messages.noEditor'));
                return;
            }

            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const query = editor.document.getText(editor.selection.isEmpty ? undefined : editor.selection);
            if (!query.trim()) {
                vscode.window.showWarningMessage(i18n.t('messages.noQuery'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('messages.explainNotSupported'));
                return;
            }

            try {
                let explainQuery: string;

                switch (dbType) {
                    case 'mysql':
                        explainQuery = `EXPLAIN ${query}`;
                        break;
                    case 'postgres':
                        explainQuery = `EXPLAIN ANALYZE ${query}`;
                        break;
                    case 'sqlite':
                        explainQuery = `EXPLAIN QUERY PLAN ${query}`;
                        break;
                    default:
                        explainQuery = `EXPLAIN ${query}`;
                }

                const resultPanel = QueryResultPanel.createOrShow(context.extensionUri, i18n);
                resultPanel.showLoading(explainQuery);

                const db = connectionManager.getSelectedDatabase();
                const result = await activeConnection.executeQuery(explainQuery, db);
                resultPanel.updateResults(explainQuery, result);

                await queryHistoryProvider.addQuery({
                    query: explainQuery,
                    connectionId: activeConnection.config.id,
                    connectionName: activeConnection.config.name,
                    executedAt: new Date(),
                    executionTime: result.executionTime,
                    rowCount: result.rowCount,
                    status: 'success'
                });

            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('messages.explainFailed', { error: message }));
            }
        })
    );

    // Set Connection Group
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.setConnectionGroup', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId) {return;}

            const groups = connectionManager.getGroups();
            const options = [
                i18n.t('groups.noGroup'),
                ...groups,
                '+ ' + i18n.t('groups.newGroup')
            ];

            const selected = await vscode.window.showQuickPick(options, {
                placeHolder: i18n.t('groups.selectGroup')
            });

            if (!selected) {return;}

            let group: string | undefined;

            if (selected === i18n.t('groups.noGroup')) {
                group = undefined;
            } else if (selected.startsWith('+ ')) {
                group = await vscode.window.showInputBox({
                    prompt: i18n.t('groups.enterGroupName'),
                    placeHolder: i18n.t('groups.groupNamePlaceholder')
                });
                if (!group) {return;}
            } else {
                group = selected;
            }

            try {
                await connectionManager.setConnectionGroup(item.connectionId, group);
                connectionTreeProvider.refresh();
                vscode.window.showInformationMessage(
                    group
                        ? i18n.t('groups.connectionMoved', { group })
                        : i18n.t('groups.connectionUngrouped')
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('groups.moveFailed', { error: message }));
            }
        })
    );

    // Rename Group
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.renameGroup', async (item: ConnectionTreeItem) => {
            if (!item?.groupName) {return;}

            const newName = await vscode.window.showInputBox({
                prompt: i18n.t('groups.enterNewGroupName'),
                value: item.groupName
            });

            if (!newName || newName === item.groupName) {return;}

            try {
                await connectionManager.renameGroup(item.groupName, newName);
                connectionTreeProvider.refresh();
                vscode.window.showInformationMessage(
                    i18n.t('groups.groupRenamed', { oldName: item.groupName, newName })
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('groups.renameFailed', { error: message }));
            }
        })
    );

    // Delete Group
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.deleteGroup', async (item: ConnectionTreeItem) => {
            if (!item?.groupName) {return;}

            const confirm = await vscode.window.showWarningMessage(
                i18n.t('groups.deleteConfirm', { name: item.groupName }),
                { modal: true },
                i18n.t('common.delete')
            );

            if (confirm) {
                try {
                    await connectionManager.deleteGroup(item.groupName);
                    connectionTreeProvider.refresh();
                    vscode.window.showInformationMessage(
                        i18n.t('groups.groupDeleted', { name: item.groupName })
                    );
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Unknown error';
                    vscode.window.showErrorMessage(i18n.t('groups.deleteFailed', { error: message }));
                }
            }
        })
    );

    // Show ERD Diagram
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.showERD', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('erd.notSupported'));
                return;
            }

            const databaseName = item?.databaseName || activeConnection.config.database || 'Database';

            const erdPanel = ERDPanel.createOrShow(context.extensionUri, i18n);
            erdPanel.showLoading();

            try {
                // Get all tables
                const tables = await activeConnection.getTables(databaseName);
                const tableInfos: TableERDInfo[] = [];

                // Get schema and foreign keys for each table
                for (const tableName of tables) {
                    const columns = await activeConnection.getTableSchema(tableName, databaseName);
                    let foreignKeys: { constraintName: string; columnName: string; referencedTable: string; referencedColumn: string }[] = [];

                    if (activeConnection.getForeignKeys) {
                        foreignKeys = await activeConnection.getForeignKeys(tableName, databaseName);
                    }

                    tableInfos.push({
                        name: tableName,
                        columns,
                        foreignKeys
                    });
                }

                erdPanel.updateERD(tableInfos, databaseName);

            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('erd.loadFailed', { error: message }));
            }
        })
    );

    // Compare Schema
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.compareSchema', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('compare.notSupported'));
                return;
            }

            const sourceTable = item?.label?.toString() || '';
            if (!sourceTable) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            // Get all tables for selection
            const databaseName = item?.databaseName || activeConnection.config.database || '';
            const tables = await activeConnection.getTables(databaseName);
            const otherTables = tables.filter(t => t !== sourceTable);

            if (otherTables.length === 0) {
                vscode.window.showWarningMessage(i18n.t('compare.noOtherTables'));
                return;
            }

            const targetTable = await vscode.window.showQuickPick(otherTables, {
                placeHolder: i18n.t('compare.selectTarget')
            });

            if (!targetTable) { return; }

            const comparePanel = SchemaComparePanel.createOrShow(context.extensionUri, i18n);
            comparePanel.showLoading();

            try {
                const sourceColumns = await activeConnection.getTableSchema(sourceTable);
                const targetColumns = await activeConnection.getTableSchema(targetTable);

                const leftTable: TableCompareInfo = { name: sourceTable, columns: sourceColumns };
                const rightTable: TableCompareInfo = { name: targetTable, columns: targetColumns };

                comparePanel.showComparison(leftTable, rightTable, databaseName, databaseName);

            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('compare.failed', { error: message }));
            }
        })
    );

    // Generate Mock Data
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.generateMockData', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('mockData.notSupported'));
                return;
            }

            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            try {
                const columns = await activeConnection.getTableSchema(tableName);
                const mockPanel = MockDataPanel.createOrShow(context.extensionUri, i18n);
                mockPanel.showGenerator(tableName, columns, dbType);

            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('mockData.loadFailed', { error: message }));
            }
        })
    );

    // Show Migration Panel
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.showMigration', async (_item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('migration.notSupported'));
                return;
            }

            MigrationPanel.createOrShow(
                context.extensionUri,
                i18n,
                context
            );
        })
    );

    // Show Monitoring Panel
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.showMonitoring', async () => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType !== 'mysql' && dbType !== 'postgres') {
                vscode.window.showWarningMessage(i18n.t('monitoring.notSupported'));
                return;
            }

            MonitoringPanel.createOrShow(
                context.extensionUri,
                activeConnection,
                activeConnection.config,
                i18n
            );
        })
    );

    // Open Query Tabs (Multi-Tab Query Editor)
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.openQueryTabs', () => {
            QueryTabPanel.createOrShow(
                context.extensionUri,
                connectionManager,
                i18n,
                queryHistoryProvider
            );
        })
    );

    // Toggle Table Favorite
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.toggleFavorite', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId || !item?.databaseName || !item?.tableName) {
                return;
            }

            try {
                const isFavorite = await connectionManager.toggleFavorite(
                    item.connectionId,
                    item.databaseName,
                    item.tableName
                );
                connectionTreeProvider.refresh();

                const message = isFavorite
                    ? i18n.t('favorites.added', { table: item.tableName })
                    : i18n.t('favorites.removed', { table: item.tableName });
                vscode.window.showInformationMessage(message);
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(i18n.t('favorites.toggleFailed', { error: message }));
            }
        })
    );

    // Toggle Read-Only Mode
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.toggleReadOnly', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId) { return; }
            const conn = connectionManager.getConnection(item.connectionId);
            if (!conn) { return; }

            const currentReadOnly = !!conn.config.readOnly;

            if (currentReadOnly) {
                // 읽기 전용 해제 → 확인 다이얼로그
                const confirmMsg = i18n.t('readOnly.emergencyConfirm', { name: conn.config.name });
                const yes = i18n.t('common.yes');
                const no = i18n.t('common.no');
                const answer = await vscode.window.showWarningMessage(confirmMsg, { modal: true }, yes, no);
                if (answer !== yes) { return; }
            }

            const updatedConfig = { ...conn.config, readOnly: !currentReadOnly };
            await connectionManager.updateConnection(updatedConfig);

            const msg = !currentReadOnly
                ? i18n.t('readOnly.enabled', { name: conn.config.name })
                : i18n.t('readOnly.disabled', { name: conn.config.name });
            vscode.window.showInformationMessage(msg);
        })
    );

    // ===== Duplicate Connection =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.duplicateConnection', async (item?: ConnectionTreeItem) => {
            const connectionId = item?.connectionId;
            if (!connectionId) { return; }
            try {
                const duplicated = await connectionManager.duplicateConnection(connectionId);
                vscode.window.showInformationMessage(
                    i18n.t('share.duplicated', { name: duplicated.name })
                );
            } catch (error) {
                vscode.window.showErrorMessage(
                    i18n.t('share.duplicateFailed', { error: (error as Error).message })
                );
            }
        })
    );

    // ===== Export Connection =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.exportConnection', async (item?: ConnectionTreeItem) => {
            const connectionId = item?.connectionId;
            if (!connectionId) { return; }
            const connection = connectionManager.getConnection(connectionId);
            if (!connection) { return; }

            try {
                const json = exportToJson([connection.config]);
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file(`${connection.config.name}.dbunny.json`),
                    filters: { 'DBunny Connection': ['dbunny.json', 'json'] },
                });
                if (!uri) { return; }
                await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf-8'));
                vscode.window.showInformationMessage(
                    i18n.t('share.exported', { path: uri.fsPath })
                );
            } catch (error) {
                vscode.window.showErrorMessage(
                    i18n.t('share.exportFailed', { error: (error as Error).message })
                );
            }
        })
    );

    // ===== Export All Connections =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.exportAllConnections', async () => {
            const allConnections = connectionManager.getAllConnections();
            if (allConnections.length === 0) {
                vscode.window.showWarningMessage(i18n.t('share.noConnections'));
                return;
            }

            try {
                const json = exportToJson(allConnections.map(c => c.config));
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file('dbunny-connections.dbunny.json'),
                    filters: { 'DBunny Connection': ['dbunny.json', 'json'] },
                });
                if (!uri) { return; }
                await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf-8'));
                vscode.window.showInformationMessage(
                    i18n.t('share.exportAll', { path: uri.fsPath })
                );
            } catch (error) {
                vscode.window.showErrorMessage(
                    i18n.t('share.exportFailed', { error: (error as Error).message })
                );
            }
        })
    );

    // ===== Import Connections =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.importConnections', async () => {
            const uris = await vscode.window.showOpenDialog({
                canSelectMany: false,
                filters: { 'DBunny Connection': ['dbunny.json', 'json'] },
            });
            if (!uris || uris.length === 0) { return; }

            try {
                const fileData = await vscode.workspace.fs.readFile(uris[0]);
                const jsonString = Buffer.from(fileData).toString('utf-8');

                const result = validateImportData(jsonString);
                if (!result.valid) {
                    vscode.window.showErrorMessage(
                        i18n.t('share.invalidFormat', { error: result.errors.join('; ') })
                    );
                    return;
                }

                const configs: ConnectionConfig[] = result.connections.map(c =>
                    toConnectionConfig(c, () => connectionManager.generateConnectionId())
                );
                const count = await connectionManager.importConnections(configs);
                vscode.window.showInformationMessage(
                    i18n.t('share.imported', { count: count.toString() })
                );
            } catch (error) {
                vscode.window.showErrorMessage(
                    i18n.t('share.importFailed', { error: (error as Error).message })
                );
            }
        })
    );

    // ===== Save as Template =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.saveAsTemplate', async (item?: ConnectionTreeItem) => {
            const connectionId = item?.connectionId;
            if (!connectionId) { return; }

            const templateName = await vscode.window.showInputBox({
                prompt: i18n.t('share.enterTemplateName'),
                placeHolder: i18n.t('share.templateNamePlaceholder'),
            });
            if (!templateName) { return; }

            const description = await vscode.window.showInputBox({
                prompt: i18n.t('share.enterTemplateDescription'),
                placeHolder: i18n.t('share.templateDescPlaceholder'),
            });

            try {
                const template = await connectionManager.saveAsTemplate(connectionId, templateName, description || undefined);
                vscode.window.showInformationMessage(
                    i18n.t('share.templateSaved', { name: template.name })
                );
            } catch (error) {
                vscode.window.showErrorMessage(
                    i18n.t('share.templateSaveFailed', { error: (error as Error).message })
                );
            }
        })
    );

    // ===== New from Template =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.newFromTemplate', async () => {
            const templates = connectionManager.getTemplates();
            if (templates.length === 0) {
                vscode.window.showWarningMessage(i18n.t('share.noTemplates'));
                return;
            }

            const selected = await vscode.window.showQuickPick(
                templates.map(t => ({
                    label: t.name,
                    description: `${t.config.type} — ${t.config.host}:${t.config.port}`,
                    detail: t.description,
                    templateId: t.id,
                })),
                { placeHolder: i18n.t('share.selectTemplate') }
            );
            if (!selected) { return; }

            const config = connectionManager.createConnectionFromTemplate(selected.templateId);
            if (!config) { return; }

            // 연결 폼을 프리필 상태로 열기 (isTemplate=true — 새 연결 + 프리필)
            ConnectionFormPanel.createOrShow(
                context.extensionUri,
                connectionManager,
                i18n,
                config,
                true // isTemplate
            );
        })
    );

    // ===== Delete Template =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.deleteTemplate', async () => {
            const templates = connectionManager.getTemplates();
            if (templates.length === 0) {
                vscode.window.showWarningMessage(i18n.t('share.noTemplates'));
                return;
            }

            const selected = await vscode.window.showQuickPick(
                templates.map(t => ({
                    label: t.name,
                    description: `${t.config.type} — ${t.config.host}:${t.config.port}`,
                    detail: t.description,
                    templateId: t.id,
                })),
                { placeHolder: i18n.t('share.selectTemplate') }
            );
            if (!selected) { return; }

            const confirm = await vscode.window.showWarningMessage(
                i18n.t('share.deleteTemplateConfirm', { name: selected.label }),
                { modal: true },
                i18n.t('common.yes')
            );
            if (!confirm) { return; }

            try {
                await connectionManager.deleteTemplate(selected.templateId);
                vscode.window.showInformationMessage(
                    i18n.t('share.templateDeleted', { name: selected.label })
                );
            } catch (error) {
                vscode.window.showErrorMessage(
                    i18n.t('share.templateDeleteFailed', { error: (error as Error).message })
                );
            }
        })
    );

    // ===== Import Data to Table =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.importData', async (item: ConnectionTreeItem) => {
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const dbType = activeConnection.config.type;
            if (dbType === 'mongodb' || dbType === 'redis') {
                vscode.window.showWarningMessage(i18n.t('dataImport.notSupported'));
                return;
            }

            // 읽기 전용 체크
            if (activeConnection.config.readOnly) {
                vscode.window.showWarningMessage(
                    i18n.t('readOnly.blocked', { keyword: 'INSERT', name: activeConnection.config.name })
                );
                return;
            }

            const tableName = item?.label?.toString() || '';
            if (!tableName) {
                vscode.window.showWarningMessage(i18n.t('messages.noTableSelected'));
                return;
            }

            const databaseName = item?.databaseName || activeConnection.config.database || '';

            try {
                const columns = await activeConnection.getTableSchema(tableName, databaseName);
                await DataImportPanel.createOrShow(
                    context.extensionUri,
                    connectionManager,
                    i18n,
                    tableName,
                    databaseName,
                    columns
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(
                    i18n.t('dataImport.loadFailed', { error: message })
                );
            }
        })
    );

    // ===== Compare Query Results (Diff) =====
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.compareResults', async () => {
            // 활성 QueryTabPanel에서 핀된 결과 목록을 가져옴
            const tabPanel = QueryTabPanel.getCurrentPanel();
            if (!tabPanel) {
                vscode.window.showWarningMessage(i18n.t('messages.noConnection'));
                return;
            }

            const pins = tabPanel.getPinnedResults();
            if (pins.length < 2) {
                vscode.window.showWarningMessage(i18n.t('diff.noPins'));
                return;
            }

            // 왼쪽 결과 선택
            const leftPick = await vscode.window.showQuickPick(
                pins.map(p => ({
                    label: p.label || `Pin ${pins.indexOf(p) + 1}`,
                    description: `${p.rowCount} rows — ${p.connectionName}`,
                    detail: p.query.substring(0, 80),
                    pinId: p.id
                })),
                { placeHolder: i18n.t('diff.selectLeft') }
            );
            if (!leftPick) { return; }

            // 오른쪽 결과 선택 (왼쪽 제외)
            const rightPins = pins.filter(p => p.id !== leftPick.pinId);
            if (rightPins.length === 0) {
                vscode.window.showWarningMessage(i18n.t('diff.noPins'));
                return;
            }

            const rightPick = await vscode.window.showQuickPick(
                rightPins.map(p => ({
                    label: p.label || `Pin ${pins.indexOf(p) + 1}`,
                    description: `${p.rowCount} rows — ${p.connectionName}`,
                    detail: p.query.substring(0, 80),
                    pinId: p.id
                })),
                { placeHolder: i18n.t('diff.selectRight') }
            );
            if (!rightPick) { return; }

            const leftPin = pins.find(p => p.id === leftPick.pinId)!;
            const rightPin = pins.find(p => p.id === rightPick.pinId)!;

            // 키 컬럼 선택 (선택사항)
            const allColumns = [...new Set([...leftPin.columns, ...rightPin.columns])];
            const keyPickItems = [
                { label: i18n.t('diff.allColumns'), description: 'Auto-detect', keyColumns: undefined as string[] | undefined },
                ...allColumns.map(col => ({
                    label: col,
                    description: 'Key column',
                    keyColumns: [col] as string[] | undefined
                }))
            ];

            const keyPick = await vscode.window.showQuickPick(
                keyPickItems,
                { placeHolder: i18n.t('diff.selectKey') }
            );

            const diffPanel = DiffPanel.createOrShow(context.extensionUri, i18n);
            diffPanel.showDiff(
                { rows: leftPin.rows, fields: leftPin.columns.map(c => ({ name: c, type: 'unknown' })), rowCount: leftPin.rowCount, executionTime: leftPin.executionTime },
                { rows: rightPin.rows, fields: rightPin.columns.map(c => ({ name: c, type: 'unknown' })), rowCount: rightPin.rowCount, executionTime: rightPin.executionTime },
                leftPin.label || leftPick.label,
                rightPin.label || rightPick.label,
                keyPick?.keyColumns
            );
        })
    );

    // ===== Routine Browser (v3.2.0) =====

    // View Routine Source
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.viewRoutine', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId || !item?.routineName) { return; }
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection || !activeConnection.getRoutineSource) {
                vscode.window.showWarningMessage(i18n.t('routine.notSupported'));
                return;
            }
            const panel = RoutinePanel.createOrShow(context.extensionUri, connectionManager, i18n);
            panel.showLoading();
            try {
                const source = await activeConnection.getRoutineSource(
                    item.routineName!,
                    item.routineType!,
                    item.databaseName
                );
                panel.showRoutine(
                    {
                        name: item.routineName!,
                        type: item.routineType!,
                        source,
                        database: item.databaseName,
                        parameters: [],
                    },
                    source
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                panel.showError(message);
            }
        })
    );

    // Execute Routine
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.executeRoutine', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId || !item?.routineName) { return; }
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection || !activeConnection.getRoutineSource) {
                vscode.window.showWarningMessage(i18n.t('routine.notSupported'));
                return;
            }
            const panel = RoutinePanel.createOrShow(context.extensionUri, connectionManager, i18n);
            panel.showLoading();
            try {
                // Fetch full routine info with parameters
                let params: { name: string; dataType: string; mode: 'IN' | 'OUT' | 'INOUT'; ordinalPosition: number }[] = [];
                if (activeConnection.getRoutines) {
                    const allRoutines = await activeConnection.getRoutines(item.databaseName);
                    const match = allRoutines.find(r => r.name === item.routineName && r.type === item.routineType);
                    if (match) { params = match.parameters; }
                }
                const source = await activeConnection.getRoutineSource(
                    item.routineName!, item.routineType!, item.databaseName
                );
                panel.showRoutine(
                    {
                        name: item.routineName!,
                        type: item.routineType!,
                        source,
                        database: item.databaseName,
                        parameters: params,
                    },
                    source
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                panel.showError(message);
            }
        })
    );

    // Drop Routine
    context.subscriptions.push(
        vscode.commands.registerCommand('dbunny.dropRoutine', async (item: ConnectionTreeItem) => {
            if (!item?.connectionId || !item?.routineName) { return; }
            const activeConnection = connectionManager.getActiveConnection();
            if (!activeConnection || !activeConnection.dropRoutine) {
                vscode.window.showWarningMessage(i18n.t('routine.notSupported'));
                return;
            }
            const confirm = await vscode.window.showWarningMessage(
                i18n.t('routine.dropConfirm', { name: item.routineName }),
                { modal: true },
                i18n.t('common.delete')
            );
            if (!confirm) { return; }
            try {
                await activeConnection.dropRoutine(item.routineName, item.routineType!, item.databaseName);
                connectionTreeProvider.refresh();
                vscode.window.showInformationMessage(
                    i18n.t('routine.dropped', { name: item.routineName })
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown error';
                vscode.window.showErrorMessage(
                    i18n.t('routine.dropFailed', { error: message })
                );
            }
        })
    );

    // Listen for connection changes to refresh tree
    connectionManager.onDidChangeConnections(() => {
        connectionTreeProvider.refresh();
    });
}
