import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { QueryExecutionOptions } from '../types/database';
import { limitSelectQuery, limitResult } from '../utils/queryLimits';
import { enableDemoForeignKeys } from '../utils/demoDatabase';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { DatabaseConnection, ConnectionConfig, QueryResult, ColumnInfo, ForeignKeyInfo, RoutineInfo, RoutineType } from '../types/database';

/**
 * SQLite database provider using sql.js (pure JavaScript/WebAssembly)
 */
export class SQLiteProvider implements DatabaseConnection {
    private db: SqlJsDatabase | null = null;
    private dbPath: string = ':memory:';

    constructor(public config: ConnectionConfig) {}

    async connect(): Promise<void> {
        try {
            this.dbPath = this.config.database || ':memory:';

            // Initialize sql.js
            const SQL = await initSqlJs();

            if (this.dbPath === ':memory:') {
                // Create in-memory database
                this.db = new SQL.Database();
            } else {
                // Load database from file or create new one
                const absolutePath = path.isAbsolute(this.dbPath)
                    ? this.dbPath
                    : path.resolve(this.dbPath);
                this.dbPath = absolutePath;

                if (fs.existsSync(absolutePath)) {
                    const buffer = fs.readFileSync(absolutePath);
                    this.db = new SQL.Database(buffer);
                    enableDemoForeignKeys(this.db, absolutePath, buffer);
                } else {
                    // Create new empty database file
                    const dir = path.dirname(absolutePath);
                    if (!fs.existsSync(dir)) {
                        fs.mkdirSync(dir, { recursive: true });
                    }
                    this.db = new SQL.Database();
                    this._saveToFile();
                }
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            throw new Error(`Failed to connect to SQLite: ${message}`);
        }
    }

    async disconnect(): Promise<void> {
        if (this.db) {
            // Save changes to file before closing (if not in-memory)
            if (this.dbPath !== ':memory:') {
                this._saveToFile();
            }
            this.db.close();
            this.db = null;
        }
    }

    private _saveToFile(): void {
        if (this.db && this.dbPath !== ':memory:') {
            const tmpPath = `${this.dbPath}.${randomUUID()}.tmp`;
            let ownsTemporaryFile = false;
            try {
                const data = this.db.export();
                const buffer = Buffer.from(data);
                enableDemoForeignKeys(this.db, this.dbPath, buffer);
                // Create a private temporary file without touching any existing file.
                const handle = fs.openSync(tmpPath, 'wx');
                ownsTemporaryFile = true;
                try {
                    fs.writeFileSync(handle, buffer);
                } finally {
                    fs.closeSync(handle);
                }
                fs.renameSync(tmpPath, this.dbPath);
                ownsTemporaryFile = false;
            } catch (error) {
                console.error('Failed to save SQLite database:', error);
                if (ownsTemporaryFile) {
                    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup errors */ }
                }
            }
        }
    }

    async executeQuery(query: string, _database?: string, options?: QueryExecutionOptions): Promise<QueryResult> {
        if (!this.db) {
            throw new Error('Not connected to database');
        }

        try {
            const startTime = Date.now();
            const trimmedQuery = query.trim().toUpperCase();

            if (trimmedQuery.startsWith('SELECT') || trimmedQuery.startsWith('PRAGMA') || trimmedQuery.startsWith('WITH')) {
                const results = this.db.exec(limitSelectQuery(query, options, 'sqlite'));
                const executionTime = Date.now() - startTime;

                if (results.length === 0) {
                    return {
                        rows: [],
                        fields: [],
                        rowCount: 0,
                        executionTime
                    };
                }

                const result = results[0];
                const fields = result.columns.map(name => ({
                    name,
                    type: 'TEXT',
                    table: undefined
                }));

                const rows = result.values.map(row => {
                    const obj: Record<string, unknown> = {};
                    result.columns.forEach((col, idx) => {
                        obj[col] = row[idx];
                    });
                    return obj;
                });

                return limitResult({
                    rows,
                    fields,
                    rowCount: rows.length,
                    executionTime
                }, options);
            } else {
                this.db.run(query);
                const executionTime = Date.now() - startTime;

                // Save changes for write operations
                this._saveToFile();

                return {
                    rows: [],
                    fields: [],
                    rowCount: this.db.getRowsModified(),
                    executionTime
                };
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            throw new Error(`Query execution failed: ${message}`);
        }
    }

    async getDatabases(): Promise<string[]> {
        // SQLite doesn't have multiple databases
        const dbName = this.dbPath === ':memory:' ? 'memory' : path.basename(this.dbPath);
        return [dbName];
    }

    async getTables(_database: string): Promise<string[]> {
        const result = await this.executeQuery(
            `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        );
        return result.rows.map((row) => row.name as string);
    }

    async getTableSchema(table: string): Promise<ColumnInfo[]> {
        // Validate identifier: only allow alphanumeric, underscore, and dot
        if (!/^[\w.]+$/i.test(table)) {
            throw new Error(`Invalid table name: ${table}`);
        }
        const safeTable = table.replace(/'/g, "''");
        const result = await this.executeQuery(`PRAGMA table_info('${safeTable}')`);
        return result.rows.map((row) => ({
            name: row.name as string,
            type: (row.type as string) || 'TEXT',
            nullable: row.notnull === 0,
            primaryKey: row.pk === 1,
            defaultValue: row.dflt_value as string | undefined
        }));
    }

    isConnected(): boolean {
        return this.db !== null;
    }

    async getCreateTableStatement(table: string): Promise<string> {
        // Validate identifier
        if (!/^[\w.]+$/i.test(table)) {
            throw new Error(`Invalid table name: ${table}`);
        }
        const safeTable = table.replace(/'/g, "''");
        const result = await this.executeQuery(
            `SELECT sql FROM sqlite_master WHERE type='table' AND name='${safeTable}'`
        );
        if (result.rows.length > 0 && result.rows[0].sql) {
            return result.rows[0].sql as string;
        }
        throw new Error(`Could not get CREATE TABLE statement for ${table}`);
    }

    async getForeignKeys(table: string): Promise<ForeignKeyInfo[]> {
        // Validate identifier
        if (!/^[\w.]+$/i.test(table)) {
            throw new Error(`Invalid table name: ${table}`);
        }
        const safeTable = table.replace(/'/g, "''");
        const result = await this.executeQuery(`PRAGMA foreign_key_list('${safeTable}')`);

        return result.rows.map((row, index) => ({
            constraintName: `fk_${table}_${index}`,
            columnName: row.from as string,
            referencedTable: row.table as string,
            referencedColumn: row.to as string
        }));
    }

    // ===== Routine Browser (v3.2.0) =====
    // SQLite supports VIEW and TRIGGER only (no stored procedures/functions)

    async getRoutines(_database?: string): Promise<RoutineInfo[]> {
        const result = await this.executeQuery(
            `SELECT name, sql, type FROM sqlite_master WHERE type IN ('view', 'trigger') ORDER BY type, name`
        );
        return result.rows.map(row => ({
            name: row['name'] as string,
            type: (row['type'] as string) as RoutineType,
            source: (row['sql'] as string) || '',
            parameters: [],
        }));
    }

    async getRoutineSource(name: string, type: RoutineType): Promise<string> {
        if (!/^[\w.]+$/i.test(name)) {
            throw new Error(`Invalid routine name: ${name}`);
        }
        const safeName = name.replace(/'/g, "''");
        const result = await this.executeQuery(
            `SELECT sql FROM sqlite_master WHERE type='${type}' AND name='${safeName}'`
        );
        return result.rows[0]?.['sql'] as string || '';
    }

    async dropRoutine(name: string, type: RoutineType): Promise<void> {
        if (!/^[\w.]+$/i.test(name)) {
            throw new Error(`Invalid routine name: ${name}`);
        }
        const safeName = name.replace(/'/g, "''");
        await this.executeQuery(`DROP ${type.toUpperCase()} IF EXISTS "${safeName}"`);
    }

    async getTriggers(): Promise<RoutineInfo[]> {
        const result = await this.executeQuery(
            `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`
        );
        return result.rows.map(row => ({
            name: row['name'] as string,
            type: 'trigger' as RoutineType,
            source: (row['sql'] as string) || '',
            parameters: [],
        }));
    }

    async getTriggerSource(name: string): Promise<string> {
        return this.getRoutineSource(name, 'trigger');
    }
}
