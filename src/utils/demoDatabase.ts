import * as fs from 'node:fs';
import * as path from 'node:path';
import initSqlJs from 'sql.js';
import type { ConnectionManager } from '../managers/connectionManager';
import type { ConnectionConfig } from '../types/database';

const SAMPLE_FILENAME = 'dbunny-sample.sqlite';
const SAMPLE_CONNECTION_ID = 'dbunny-sample-sqlite';
// SQLite의 application_id로 확장이 만든 샘플 파일을 식별한다.
const SAMPLE_APPLICATION_ID = 0x4442554e;

async function createSampleFile(filename: string): Promise<void> {
    const SQL = await initSqlJs();
    const temporaryDirectory = fs.mkdtempSync(path.join(path.dirname(filename), 'sample-init-'));
    const temporaryFile = path.join(temporaryDirectory, SAMPLE_FILENAME);
    try {
        const db = new SQL.Database();
        try {
            db.run(`PRAGMA application_id = ${SAMPLE_APPLICATION_ID}`);
            fs.writeFileSync(temporaryFile, db.export(), { flag: 'wx' });
        } finally {
            db.close();
        }
        try {
            fs.copyFileSync(temporaryFile, filename, fs.constants.COPYFILE_EXCL);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
        }
    } finally {
        fs.rmSync(temporaryFile, { force: true });
        fs.rmdirSync(temporaryDirectory);
    }
}

async function getSampleFile(storagePath: string): Promise<string> {
    if (!path.isAbsolute(storagePath)) { throw new Error('Invalid sample storage path'); }

    await fs.promises.mkdir(storagePath, { recursive: true });
    const filename = path.join(await fs.promises.realpath(storagePath), SAMPLE_FILENAME);
    const existing = await fs.promises.lstat(filename).catch(error => {
        if (error.code !== 'ENOENT') { throw error; }
        return undefined;
    });
    if (!existing) { await createSampleFile(filename); }

    // 링크나 다른 SQLite 파일을 샘플로 열지 않는다.
    if (!fs.lstatSync(filename).isFile()) { throw new Error('Invalid sample database file'); }
    const header = Buffer.alloc(72);
    const handle = fs.openSync(filename, 'r');
    try {
        const size = fs.readSync(handle, header, 0, header.length, 0);
        if (size !== header.length || header.toString('ascii', 0, 16) !== 'SQLite format 3\0' ||
            header.readUInt32BE(68) !== SAMPLE_APPLICATION_ID) {
            throw new Error('Invalid sample database file');
        }
    } finally {
        fs.closeSync(handle);
    }
    return filename;
}

/** 샘플 파일의 기존 연결과 저장된 설정을 재사용한다. */
export async function getOrCreateDemoConnection(manager: ConnectionManager, name: string): Promise<ConnectionConfig> {
    await manager.ready;
    const filename = await getSampleFile(manager.context.globalStorageUri.fsPath);
    for (const { config } of manager.getAllConnections()) {
        if (config.type !== 'sqlite' || !config.database || path.basename(config.database).toLowerCase() !== SAMPLE_FILENAME) {
            continue;
        }
        // 저장 경로의 디렉터리 별칭도 같은 샘플로 인식한다.
        const directory = await fs.promises.realpath(path.dirname(path.resolve(config.database))).catch(() => undefined);
        if (directory && path.relative(path.join(directory, path.basename(config.database)), filename) === '') {
            return config;
        }
    }

    const sample: ConnectionConfig = {
        id: manager.getConnection(SAMPLE_CONNECTION_ID) ? manager.generateConnectionId() : SAMPLE_CONNECTION_ID,
        name, type: 'sqlite', host: '', port: 0, username: '', database: filename
    };
    await manager.addConnection(sample);
    return sample;
}
