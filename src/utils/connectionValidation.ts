import type { ConnectionConfig } from '../types/database';

/** The same checks run in the form and before the host tests or persists a connection. */
export function invalidConnectionFields(config: ConnectionConfig): string[] {
    const fields: string[] = [];
    const missing = (value: unknown) => typeof value !== 'string' || !value.trim();
    const invalidPort = (port: number) => !Number.isInteger(port) || port < 1 || port > 65535;

    if (!['mysql', 'postgres', 'sqlite', 'mongodb', 'redis', 'h2'].includes(config.type)) {
        fields.push('type');
    }
    if (missing(config.name)) { fields.push('name'); }
    if (config.type === 'sqlite') {
        if (missing(config.database)) { fields.push('sqlitePath'); }
        return fields;
    }
    if (missing(config.host)) { fields.push('host'); }
    if (invalidPort(config.port)) { fields.push('port'); }
    if (config.ssh) {
        if (missing(config.ssh.host)) { fields.push('sshHost'); }
        if (invalidPort(config.ssh.port)) { fields.push('sshPort'); }
        if (missing(config.ssh.username)) { fields.push('sshUsername'); }
    }
    return fields;
}
