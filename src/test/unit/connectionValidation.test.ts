import * as assert from 'node:assert/strict';
import { invalidConnectionFields } from '../../utils/connectionValidation';
import type { ConnectionConfig } from '../../types/database';

suite('Connection form validation', () => {
    const config: ConnectionConfig = {
        id: 'local', type: 'postgres', name: 'Orders', host: 'localhost', port: 5432, username: ''
    };

    test('server engines require a host and integer port but allow blank credentials', () => {
        for (const type of ['mysql', 'postgres', 'mongodb', 'redis', 'h2'] as const) {
            assert.deepEqual(invalidConnectionFields({ ...config, type, host: '   ', password: '' }), ['host']);
            for (const port of [0, -1, 1.5, 65536, NaN, '5432', 'invalid']) {
                assert.deepEqual(invalidConnectionFields({ ...config, type, port: port as number }), ['port']);
            }
            for (const port of [1, 65535]) {
                assert.deepEqual(invalidConnectionFields({ ...config, type, port, password: '' }), []);
            }
        }
    });

    test('SQLite validates the path instead of hidden server and SSH settings', () => {
        const local: ConnectionConfig = {
            ...config, type: 'sqlite', host: '', port: 0, ssh: { host: '', port: 0, username: '' }
        };
        assert.deepEqual(invalidConnectionFields({ ...local, name: ' ', database: '   ' }), ['name', 'sqlitePath']);
        assert.deepEqual(invalidConnectionFields({ ...local, database: 'data/orders.db' }), []);
    });

    test('SSH errors point to the tunnel fields in keyboard order', () => {
        const ssh = { host: ' ', port: 65536, username: '' };
        assert.deepEqual(invalidConnectionFields({ ...config, name: '', ssh }), ['name', 'sshHost', 'sshPort', 'sshUsername']);
        assert.deepEqual(invalidConnectionFields({ ...config, ssh: { host: 'localhost', port: 22, username: 'db' } }), []);
    });
});
