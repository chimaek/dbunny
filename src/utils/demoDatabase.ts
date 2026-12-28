import * as fs from 'node:fs';
import * as path from 'node:path';
import initSqlJs, { type Database } from 'sql.js';
import type { ConnectionManager } from '../managers/connectionManager';
import type { ConnectionConfig } from '../types/database';
import { hasPendingQueries } from './guardedConnection';

const SAMPLE_FILENAME = 'dbunny-sample.sqlite';
const SAMPLE_CONNECTION_ID = 'dbunny-sample-sqlite';
// SQLite의 application_id로 확장이 만든 샘플 파일을 식별한다.
const SAMPLE_APPLICATION_ID = 0x4442554e;

const sampleData = `
    PRAGMA application_id = ${SAMPLE_APPLICATION_ID};
    PRAGMA foreign_keys = ON;
    BEGIN;
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL CHECK (price >= 0));
    CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        ordered_at TEXT NOT NULL
    );
    INSERT INTO customers VALUES (1, '달토끼'), (2, '별토끼'), (3, '구름토끼');
    INSERT INTO products VALUES (1, '당근 주스', 3500), (2, '토끼 머그컵', 12000), (3, '초록 노트', 4500);
    INSERT INTO orders VALUES
        (1, 1, 1, 2, '2026-01-10'), (2, 1, 2, 1, '2026-01-12'),
        (3, 2, 3, 3, '2026-01-15'), (4, 2, 1, 1, '2026-01-17');
    PRAGMA user_version = 1;
    COMMIT;`;

export function readDemoQuery(extensionPath: string): Promise<string> {
    return fs.promises.readFile(path.join(extensionPath, 'resources', 'samples', 'orders.sql'), 'utf8');
}

function isSampleHeader(header: Buffer): boolean {
    return header.length >= 72 && header.toString('ascii', 0, 16) === 'SQLite format 3\0' &&
        header.readUInt32BE(68) === SAMPLE_APPLICATION_ID;
}

// sql.js의 export()는 연결을 다시 열어 세션 설정을 초기화한다.
export function enableDemoForeignKeys(db: Database, filename: string, data: Buffer): void {
    if (path.basename(filename).toLowerCase() === SAMPLE_FILENAME && isSampleHeader(data)) {
        db.run('PRAGMA foreign_keys = ON');
    }
}

function sampleHeader(filename: string): Buffer | undefined {
    const file = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!file) { return undefined; }
    if (!file.isFile() || file.nlink !== 1) { throw new Error('Invalid sample database file'); }
    const header = Buffer.alloc(72);
    const handle = fs.openSync(filename, 'r');
    try {
        const size = fs.readSync(handle, header, 0, header.length, 0);
        if (size !== header.length || !isSampleHeader(header)) { throw new Error('Invalid sample database file'); }
    } finally {
        fs.closeSync(handle);
    }
    return header;
}

async function prepareSampleFile(manager: ConnectionManager, filename: string, config: ConnectionConfig | undefined, reset: boolean): Promise<void> {
    const prior = sampleHeader(filename);
    if (prior && !reset && prior.readUInt32BE(60) !== 0) { return; }
    const SQL = await initSqlJs();
    if (prior && config) {
        if (config.readOnly) { throw new Error('Read-only sample database'); }
        const active = manager.getActiveConnection();
        if (active?.config.id === config.id) {
            if (hasPendingQueries(active)) { throw new Error('Sample query in progress'); }
            await manager.disconnect();
        }
    }

    // 이전 샘플에는 데이터가 없었다. 기존 사용자 테이블을 보존하면서 한 번만 추가한다.
    const existing = sampleHeader(filename);
    if (existing && !reset && existing.readUInt32BE(60) !== 0) { return; }
    const temporaryDirectory = fs.mkdtempSync(path.join(path.dirname(filename), 'sample-init-'));
    const temporaryFile = path.join(temporaryDirectory, SAMPLE_FILENAME);
    try {
        const db = new SQL.Database(existing && !reset ? fs.readFileSync(filename) : undefined);
        try {
            db.run(sampleData);
            fs.writeFileSync(temporaryFile, db.export(), { flag: 'wx' });
        } finally {
            db.close();
        }
        if (existing) {
            fs.renameSync(temporaryFile, filename);
        } else {
            try {
                fs.copyFileSync(temporaryFile, filename, fs.constants.COPYFILE_EXCL);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
            }
            if (!sampleHeader(filename)) { throw new Error('Invalid sample database file'); }
        }
    } finally {
        fs.rmSync(temporaryFile, { force: true });
        fs.rmdirSync(temporaryDirectory);
    }
}

/** 샘플 파일의 기존 연결과 저장된 설정을 재사용한다. */
export async function getOrCreateDemoConnection(manager: ConnectionManager, name: string, reset = false): Promise<ConnectionConfig> {
    await manager.ready;
    const storagePath = manager.context.globalStorageUri.fsPath;
    if (!path.isAbsolute(storagePath)) { throw new Error('Invalid sample storage path'); }
    await fs.promises.mkdir(storagePath, { recursive: true });
    const filename = path.join(await fs.promises.realpath(storagePath), SAMPLE_FILENAME);
    let existing: ConnectionConfig | undefined;
    for (const { config } of manager.getAllConnections()) {
        if (config.type !== 'sqlite' || !config.database || path.basename(config.database).toLowerCase() !== SAMPLE_FILENAME) {
            continue;
        }
        // 저장 경로의 디렉터리 별칭도 같은 샘플로 인식한다.
        const directory = await fs.promises.realpath(path.dirname(path.resolve(config.database))).catch(() => undefined);
        if (directory && path.relative(path.join(directory, path.basename(config.database)), filename) === '') {
            existing = config;
            if (manager.isConnected(config.id)) { break; }
        }
    }
    await prepareSampleFile(manager, filename, existing, reset);
    if (existing) { return existing; }

    const sample: ConnectionConfig = {
        id: manager.getConnection(SAMPLE_CONNECTION_ID) ? manager.generateConnectionId() : SAMPLE_CONNECTION_ID,
        name, type: 'sqlite', host: '', port: 0, username: '', database: filename
    };
    await manager.addConnection(sample);
    return sample;
}
