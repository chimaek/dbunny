import { createNonce, secureWebviewHtml, serializeForWebview } from '../utils/webviewSecurity';
import { invalidConnectionFields } from '../utils/connectionValidation';
import * as vscode from 'vscode';
import { ConnectionConfig, CONNECTION_COLOR_PRESETS } from '../types/database';
import { ConnectionManager } from '../managers/connectionManager';
import { I18n } from '../utils/i18n';

/**
 * Webview panel for connection form (add/edit)
 */
export class ConnectionFormPanel {
    private readonly _nonce = createNonce();
    public static currentPanel: ConnectionFormPanel | undefined;
    private readonly _panel: vscode.WebviewPanel;
    private pendingAction?: 'saveOnly' | 'test';
    private readonly _extensionUri: vscode.Uri;
    private _disposables: vscode.Disposable[] = [];

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        private connectionManager: ConnectionManager,
        private i18n: I18n,
        private existingConfig?: ConnectionConfig,
        private isTemplate: boolean = false
    ) {
        this._panel = panel;
        this._extensionUri = extensionUri;

        this._panel.webview.html = secureWebviewHtml(this._getHtmlContent(), this._panel.webview, this._nonce);

        this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

        this._panel.webview.onDidReceiveMessage(
            async (message) => {
                const action = message.command;
                if (action === 'test' || action === 'saveOnly') {
                    if (this.pendingAction) { return; }
                    if (!message.data || typeof message.data !== 'object') { return; }
                    const fields = invalidConnectionFields(message.data);
                    if (fields.length) {
                        await this._panel.webview.postMessage({ command: 'validation', fields });
                        return;
                    }
                    message.data.id = this.isTemplate ? '' : this.existingConfig?.id || '';
                    if (message.data.type === 'sqlite') { delete message.data.ssh; }
                    this.pendingAction = action;
                    try {
                        if (action === 'saveOnly') {
                            await this._handleSaveOnly(message.data);
                        } else {
                            await this._handleTest(message.data);
                        }
                    } finally {
                        this.pendingAction = undefined;
                    }
                    return;
                }
                switch (action) {
                    case 'cancel':
                        this._panel.dispose();
                        break;
                    case 'browseFile':
                        await this._handleBrowseFile();
                        break;
                }
            },
            null,
            this._disposables
        );
    }

    /**
     * Create or show the connection form panel
     */
    public static createOrShow(
        extensionUri: vscode.Uri,
        connectionManager: ConnectionManager,
        i18n: I18n,
        existingConfig?: ConnectionConfig,
        isTemplate: boolean = false
    ): void {
        const column = vscode.window.activeTextEditor
            ? vscode.window.activeTextEditor.viewColumn
            : undefined;

        if (ConnectionFormPanel.currentPanel) {
            ConnectionFormPanel.currentPanel._panel.reveal(column);
            return;
        }

        // 템플릿에서 온 경우 새 연결로 취급 (프리필만)
        const isEditMode = existingConfig && !isTemplate;
        const panel = vscode.window.createWebviewPanel(
            'dbunnyConnectionForm',
            isEditMode ? i18n.t('connection.editConnection') : i18n.t('connection.addConnection'),
            column || vscode.ViewColumn.One,
            {
                enableScripts: true,
                localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'resources')]
            }
        );

        ConnectionFormPanel.currentPanel = new ConnectionFormPanel(
            panel,
            extensionUri,
            connectionManager,
            i18n,
            existingConfig,
            isTemplate
        );
    }

    private async _handleSaveOnly(data: ConnectionConfig): Promise<void> {
        try {
            if (this.existingConfig && !this.isTemplate) {
                data.group = this.existingConfig.group;
                if (this.existingConfig.type === data.type) {
                    data.options = this.existingConfig.options;
                }
                await this.connectionManager.updateConnection(data);
                vscode.window.showInformationMessage(
                    this.i18n.t('messages.connectionUpdated', { name: data.name })
                );
            } else {
                data.id = this.connectionManager.generateConnectionId();
                await this.connectionManager.addConnection(data);
                vscode.window.showInformationMessage(
                    this.i18n.t('messages.connectionAdded', { name: data.name })
                );
            }
            this._panel.dispose();
        } catch {
            const message = this.i18n.getCurrentLanguage() === 'ko'
                ? '연결을 저장하지 못했습니다. 연결 설정을 확인하고 다시 시도하세요.'
                : 'Could not save the connection. Check the settings and try again.';
            this._panel.webview.postMessage({ command: 'saveFailed', message });
        }
    }

    private async _handleTest(data: ConnectionConfig): Promise<void> {
        try {
            this._panel.webview.postMessage({ command: 'testing', status: true });
            const result = await this.connectionManager.testConnection(data);
            this._panel.webview.postMessage({
                command: 'testResult',
                success: result.success,
                message: result.success
                    ? this.i18n.t('connection.testSuccess')
                    : this.i18n.t('connection.testFailed', {
                        error: this.i18n.t(`connection.testError.${result.error.kind}`)
                    })
            });
        } catch {
            this._panel.webview.postMessage({
                command: 'testResult',
                success: false,
                message: this.i18n.t('connection.testFailed', { error: this.i18n.t('connection.testError.unknown') })
            });
        } finally {
            this._panel.webview.postMessage({ command: 'testing', status: false });
        }
    }

    private async _handleBrowseFile(): Promise<void> {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters: {
                'SQLite Database': ['db', 'sqlite', 'sqlite3', 'db3'],
                'All Files': ['*']
            },
            title: this.i18n.t('connection.selectSqliteFile') || 'Select SQLite Database File'
        });

        if (result && result.length > 0) {
            const filePath = result[0].fsPath;
            this._panel.webview.postMessage({
                command: 'fileSelected',
                path: filePath
            });
        }
    }

    private _getHtmlContent(): string {
        const config = this.existingConfig;
        const editing = !!config && !this.isTemplate;
        const ko = this.i18n.getCurrentLanguage() === 'ko';
        const label = (key: string) => this.i18n.t('webview.connectionForm.' + key);
        const safe = (value?: string) => this._escapeHtml(value ?? '');
        const assets = this._panel.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'resources', 'workbench'));
        const engines = { mysql: 'MySQL', postgres: 'PostgreSQL', sqlite: 'SQLite', mongodb: 'MongoDB', redis: 'Redis', h2: 'H2' };
        const type = config?.type || 'mysql';
        const title = label(editing ? 'editTitle' : 'title');
        const portError = ko ? '1부터 65535까지 정수로 입력하세요.' : 'Enter a whole number from 1 to 65535.';
        const optional = label('optional');
        const input = (id: string, caption: string, value = '', placeholder = '', error = '', kind = 'text') => `
            <div class="field">
                <label for="${id}"><span id="${id}Label">${caption}</span>${error ? '' : ` <small>(${optional})</small>`}</label>
                <input id="${id}" type="${kind}" value="${safe(value)}" placeholder="${safe(placeholder)}"
                    ${id === 'port' || id === 'sshPort' ? 'inputmode="numeric"' : ''}
                    ${error ? `required aria-describedby="${id}Error"` : ''}>
                ${error ? `<span class="error" id="${id}Error" hidden>${error}</span>` : ''}
            </div>`;
        const t = {
            cancel: this.i18n.t('webview.common.cancel'),
            testConnection: label('testConnection'),
            saveConnection: label(editing ? 'updateConnection' : 'saveConnection'),
            testing: label('testing')
        };
        const presets = CONNECTION_COLOR_PRESETS;
        const none = ko ? '색상 없음' : 'No color';
        const fields = Object.entries(engines);
        return `<!DOCTYPE html>
<html lang="${ko ? 'ko' : 'en'}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${title}</title>
    <link rel="stylesheet" href="${assets}/font.css">
    <link rel="stylesheet" href="${assets}/connection.css">
</head>
<body>
<main>
    <form id="connectionForm" novalidate autocomplete="off">
        <header>
            <h1 class="ts-title">${title}</h1>
            <label class="option"><input type="checkbox" id="readOnly" ${config?.readOnly ? 'checked' : ''}>
                ${ko ? '읽기 전용' : 'Read-only'}</label>
        </header>
        <fieldset class="engines">
            <legend>${ko ? '데이터베이스 종류' : 'Database type'}</legend>
            <div class="engine-list">
            ${fields.map(([key, label]) => `<label>
                <input type="radio" name="engine" value="${key}" ${type === key ? 'checked' : ''}>
                <span>${label}</span>
            </label>`).join('')}
            </div>
            <select id="type" aria-label="${ko ? '데이터베이스 종류' : 'Database type'}">
                ${fields.map(([key, label]) => `<option value="${key}" ${type === key ? 'selected' : ''}>${label}</option>`).join('')}
            </select>
        </fieldset>
        <div class="workspace">
            <section>
                <h2>${label('connectionDetails')}</h2>
                ${input('name', label('connectionName'), config?.name, label('connectionNamePlaceholder'), ko ? '연결 이름을 입력하세요.' : 'Enter a connection name.')}
                <fieldset id="connectionFields">
                    <div class="row">
                        ${input('host', label('host'), config?.host ?? 'localhost', 'localhost', ko ? '호스트 주소를 입력하세요.' : 'Enter a host.')}
                        ${input('port', label('port'), config?.port?.toString(), '', portError)}
                    </div>
                    ${input('database', label('database'), config?.type === 'sqlite' ? '' : config?.database, 'mydb')}
                    <div class="row even">
                        ${input('username', label('username'), config?.username, '')}
                        ${input('password', label('password'), '', editing ? (ko ? '비워 두면 기존 값 유지' : 'Leave blank to keep') : '', '', 'password')}
                    </div>
                </fieldset>
                <fieldset id="sqliteFields" hidden>
                    <div class="file">
                        ${input('sqlitePath', ko ? 'SQLite 파일 경로' : 'SQLite file path', config?.type === 'sqlite' ? config.database : '', '/path/to/database.db',
                            ko ? 'SQLite 파일을 선택하거나 경로를 입력하세요.' : 'Choose a SQLite file or enter a path.')}
                        <button class="secondary" type="button" id="browse">${ko ? '찾아보기' : 'Browse'}</button>
                    </div>
                </fieldset>
                <fieldset id="h2Fields" hidden>
                    <label for="h2DbType">${ko ? 'H2 저장 방식' : 'H2 storage'}</label>
                    <select id="h2DbType">
                        <option value="mem">${ko ? '메모리' : 'In memory'}</option>
                        <option value="file" ${config?.h2Mode?.dbType === 'file' ? 'selected' : ''}>${ko ? '파일' : 'File'}</option>
                    </select>
                    ${input('h2DbPath', ko ? '데이터베이스 이름' : 'Database name', config?.h2Mode?.dbPath, 'testdb')}
                    <details>
                        <summary>${ko ? 'H2 서버 시작 방법' : 'Start the H2 server'}</summary>
                        <p>${ko ? 'H2 콘솔과 별도로 터미널에서 PostgreSQL 프로토콜을 켜세요.' : 'Start the PostgreSQL server in a terminal. H2 Console alone does not enable it.'}
                        <a href="https://h2database.com/html/download.html">${ko ? 'H2 다운로드' : 'Download H2'}</a></p>
                        <code>java -cp h2*.jar org.h2.tools.Server -tcp -pg -pgPort 5435 -ifNotExists</code>
                    </details>
                </fieldset>
                <div id="tunnel">
                    <label class="option"><input type="checkbox" id="useSSH" ${config?.ssh ? 'checked' : ''}>${label('sshTunnel')}</label>
                    <fieldset id="sshFields" hidden>
                        <div class="row">
                            ${input('sshHost', label('sshHost'), config?.ssh?.host, 'bastion.example.com', ko ? 'SSH 호스트를 입력하세요.' : 'Enter an SSH host.')}
                            ${input('sshPort', label('sshPort'), String(config?.ssh?.port ?? 22), '22', portError)}
                        </div>
                        <div class="row even">
                            ${input('sshUsername', label('sshUsername'), config?.ssh?.username, 'ubuntu', ko ? 'SSH 사용자명을 입력하세요.' : 'Enter an SSH username.')}
                            ${input('sshPassword', label('sshPassword'), '', editing ? (ko ? '비워 두면 기존 값 유지' : 'Leave blank to keep') : '', '', 'password')}
                        </div>
                    </fieldset>
                </div>
            </section>
            <aside>
                <h2>${ko ? '연결 대상' : 'Connection target'}</h2>
                <div class="target">
                    <span class="target-type" id="engineName"></span>
                    <strong id="destination" dir="auto"></strong>
                    <span id="targetDatabase"></span>
                    <span id="targetSSH" hidden></span>
                </div>
                <p id="access"></p>
                <fieldset id="palette">
                    <legend>${ko ? '연결 색상' : 'Connection color'}</legend>
                    <div class="swatches">
                        <label title="${none}"><input type="radio" name="color" value="" aria-label="${none}" ${!config?.color ? 'checked' : ''}><span class="none"></span></label>
                        ${presets.map(c => `<label title="${ko ? c.label : c.labelEn}">
                            <input type="radio" name="color" value="${c.id}" aria-label="${ko ? c.label : c.labelEn}" ${config?.color?.id === c.id ? 'checked' : ''}>
                            <span style="background:${c.hex}"></span></label>`).join('')}
                    </div>
                    <div id="labelRow" hidden>
                        ${input('colorLabel', ko ? '환경 이름' : 'Environment label', config?.color?.label)}
                    </div>
                    <p id="production" hidden>${ko ? '운영 연결입니다. 쿼리 실행 시 경고가 표시됩니다.' : 'Production connection. A warning appears in the SQL editor.'}</p>
                </fieldset>
            </aside>
        </div>
        <footer>
            <div id="testMessage" role="status" aria-live="polite" hidden></div>
            <div class="actions">
                <button type="button" id="cancel">${t.cancel}</button>
                <button type="button" class="secondary" id="testBtn">${t.testConnection}</button>
                <button type="submit" class="primary ts-button" id="saveBtn">${t.saveConnection}</button>
            </div>
        </footer>
    </form>
</main>
<script nonce="${this._nonce}">
        const vscode = acquireVsCodeApi();
        const byId = id => document.getElementById(id);
        const value = id => byId(id).value;
        const form = byId('connectionForm');
        const engines = ${serializeForWebview(engines)};
        const colors = ${serializeForWebview(presets)};
        const invalidFields = ${invalidConnectionFields.toString()};
        const defaultPorts = { mysql: 3306, postgres: 5432, sqlite: 0, mongodb: 27017, redis: 6379, h2: 5435 };
        const ports = { ...defaultPorts };
        const users = { h2: 'sa' };
        let type = value('type');
        let validated = false;
        let busy = false;
        let changedDuringTest = false;
        const portNumber = id => /^[0-9]+$/.test(value(id)) ? Number(value(id)) : 0;
        const testStatus = byId('testMessage');

        function readConnection() {
            const local = type === 'sqlite';
            const data = {
                type, name: value('name').trim(), readOnly: byId('readOnly').checked,
                host: local ? 'localhost' : value('host').trim(),
                port: local ? 0 : portNumber('port'),
                username: local ? '' : value('username'),
                password: local ? '' : value('password'),
                database: value(local ? 'sqlitePath' : 'database').trim()
            };
            if (!local && byId('useSSH').checked) {
                data.ssh = {
                    host: value('sshHost').trim(), port: portNumber('sshPort'),
                    username: value('sshUsername').trim(), password: value('sshPassword')
                };
            }
            if (type === 'h2') {
                data.h2Mode = { protocol: '${config?.h2Mode?.protocol === 'ssl' ? 'ssl' : 'tcp'}', dbType: value('h2DbType'), dbPath: value('h2DbPath').trim() };
            }
            const color = colors.find(c => c.id === form.elements.color.value);
            if (color) {
                data.color = { id: color.id, hex: color.hex, label: value('colorLabel').trim() || undefined };
            }
            return data;
        }

        function markErrors(fields, focus) {
            for (const hint of form.querySelectorAll('.error')) {
                const id = hint.id.slice(0, -5);
                const invalid = fields.includes(id);
                hint.hidden = !invalid;
                byId(id).setAttribute('aria-invalid', String(invalid));
            }
            if (focus && fields.length) {
                byId(fields[0]).focus();
            }
        }

        function refresh() {
            const data = readConnection();
            const local = data.type === 'sqlite';
            byId('connectionFields').hidden = local;
            byId('sqliteFields').hidden = !local;
            byId('h2Fields').hidden = data.type !== 'h2';
            byId('tunnel').hidden = local;
            byId('sshFields').hidden = !data.ssh;
            const file = value('h2DbType') === 'file';
            byId('h2DbPathLabel').textContent = file ? '${ko ? '파일 경로' : 'File path'}' : '${ko ? '데이터베이스 이름' : 'Database name'}';
            byId('h2DbPath').placeholder = file ? './data/mydb' : 'testdb';
            byId('engineName').textContent = engines[type];
            byId('destination').textContent = local ? data.database || '${ko ? '파일을 선택하세요' : 'Choose a file'}'
                : (data.host || '…') + ':' + (value('port') || '…');
            byId('targetDatabase').textContent = local ? '' : data.h2Mode?.dbPath || data.database || '';
            byId('targetSSH').hidden = !data.ssh;
            byId('targetSSH').textContent = data.ssh ? 'SSH · ' + (data.ssh.host || '…') + ':' + (value('sshPort') || '…') : '';
            byId('access').textContent = data.readOnly
                ? '${ko ? '읽기 전용 · 쓰기 쿼리를 차단합니다.' : 'Read-only · Write queries are blocked.'}'
                : '${ko ? '서버 권한에 따라 쓰기 쿼리도 실행할 수 있습니다.' : 'Write queries depend on database permissions.'}';
            byId('labelRow').hidden = !data.color;
            byId('production').hidden = data.color?.id !== 'red';
            if (validated) { markErrors(invalidFields(data), false); }
        }

        function chooseEngine(next) {
            if (!Object.hasOwn(engines, next)) { return; }
            if (type !== next) {
                ports[type] = value('port');
                users[type] = value('username');
                type = next;
                byId('port').value = ports[type];
                byId('username').value = users[type] ?? '';
                validated = false;
                markErrors([], false);
            }
            byId('type').value = type;
            form.elements.engine.value = type;
            byId('port').placeholder = defaultPorts[type];
        }

        function changed() {
            testStatus.hidden = true;
            changedDuringTest = true;
            refresh();
        }

        function setBusy(action) {
            busy = !!action;
            byId('saveBtn').disabled = busy;
            byId('saveBtn').textContent = action === 'saveOnly' ? '${ko ? '저장 중…' : 'Saving…'}' : ${serializeForWebview(t.saveConnection)};
            byId('testBtn').disabled = busy;
            byId('cancel').disabled = action === 'saveOnly';
            byId('testBtn').textContent = action === 'test' ? ${serializeForWebview(t.testing)} : ${serializeForWebview(t.testConnection)};
        }

        function submit(command) {
            if (busy) { return; }
            const data = readConnection();
            const fields = invalidFields(data);
            validated = true;
            testStatus.hidden = true;
            markErrors(fields, true);
            if (fields.length) { return; }
            changedDuringTest = false;
            setBusy(command);
            vscode.postMessage({ command, data });
        }

        form.addEventListener('input', event => {
            if (event.target.name === 'engine' || event.target.id === 'type') {
                chooseEngine(event.target.value);
            }
            changed();
        });
        form.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !event.isComposing && !busy) { byId('cancel').click(); }
        });
        form.addEventListener('submit', event => { event.preventDefault(); submit('saveOnly'); });
        byId('testBtn').addEventListener('click', () => submit('test'));
        byId('cancel').addEventListener('click', () => vscode.postMessage({ command: 'cancel' }));
        byId('browse').addEventListener('click', () => vscode.postMessage({ command: 'browseFile' }));
        window.addEventListener('message', ({ data: message }) => {
            switch (message.command) {
                case 'validation':
                    setBusy(null);
                    markErrors(message.fields, true);
                    break;
                case 'testing':
                    setBusy(message.status ? 'test' : null);
                    break;
                case 'saveFailed':
                case 'testResult':
                    if (message.command === 'saveFailed') {
                        setBusy(null);
                        byId('saveBtn').focus();
                    } else if (changedDuringTest) { return; }
                    testStatus.className = message.success ? 'success' : 'failure';
                    testStatus.textContent = message.message;
                    testStatus.hidden = false;
                    break;
                case 'fileSelected':
                    byId('sqlitePath').value = message.path;
                    changed();
                    byId('sqlitePath').focus();
                    break;
            }
        });
        if (${config?.port == null} && type !== 'sqlite') { byId('port').value = defaultPorts[type]; }
        chooseEngine(type);
        refresh();
</script>
</body>
</html>`;
    }

    private _escapeHtml(text: string): string {
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    public dispose(): void {
        ConnectionFormPanel.currentPanel = undefined;
        this._panel.dispose();
        while (this._disposables.length) {
            const disposable = this._disposables.pop();
            if (disposable) {
                disposable.dispose();
            }
        }
    }
}
