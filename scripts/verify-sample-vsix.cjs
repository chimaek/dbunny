const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runVSCodeCommand } = require('@vscode/test-electron');
const { getTestVersions } = require('./test-versions.cjs');

async function cli(executable, version, args) {
    if (process.platform !== 'win32') {
        return (await runVSCodeCommand(args, { version })).stdout;
    }

    // Windows code.cmd normally starts the CLI this way. Pass arguments directly
    // to Code.exe so paths containing spaces do not depend on shell quoting.
    const [launcher] = resolveCliArgsFromVSCodeExecutablePath(executable);
    const cliEntry = fs.readFileSync(launcher, 'utf8').match(/"%~dp0([^"\r\n]*\\out\\cli\.js)"/i)?.[1];
    assert.ok(cliEntry, 'Cannot resolve the installed VS Code CLI');
    const cliPath = path.resolve(path.dirname(launcher), cliEntry);
    const relative = path.relative(path.dirname(executable), cliPath);
    assert.ok(!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep) && fs.existsSync(cliPath));
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.VSCODE_DEV;
    const result = spawnSync(executable, [cliPath, ...args], {
        env, encoding: 'utf8', windowsHide: true, timeout: 60000
    });
    if (result.error) { throw result.error; }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
}

async function verifyInstall(archive, version) {
    const logDirectory = path.resolve(__dirname, '../test-results/sample-vsix');
    fs.mkdirSync(logDirectory, { recursive: true });
    const root = fs.mkdtempSync(path.join(logDirectory, 'run-'));
    const profile = path.join(root, 'profile');
    const extensions = path.join(root, 'extensions');
    const harness = path.join(root, 'harness');
    fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
    fs.mkdirSync(harness);
    fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
        'extensions.autoUpdate': false,
        'extensions.autoCheckUpdates': false,
        'telemetry.telemetryLevel': 'off',
        'workbench.startupEditor': 'none',
        'window.title': 'DBunny Sample VSIX ' + path.basename(root)
    }));
    fs.writeFileSync(path.join(harness, 'package.json'), JSON.stringify({
        publisher: 'dbunny-fixture',
        name: 'sample-install',
        version: '0.0.0',
        engines: { vscode: '^1.100.0' },
        main: './index.cjs',
        activationEvents: ['onStartupFinished']
    }));
    fs.copyFileSync(path.join(__dirname, 'sample-vsix-fixture.cjs'), path.join(harness, 'index.cjs'));
    // Native walkthrough tabs can retain a generic Welcome title. Observe the selected guide instead.
    const observer = path.join(root, 'observer');
    fs.mkdirSync(observer);
    fs.writeFileSync(path.join(observer, 'package.json'), JSON.stringify({
        publisher: 'dbunny-fixture',
        name: 'walkthrough-observer',
        version: '0.0.0',
        engines: { vscode: '^1.100.0' },
        main: './index.cjs',
        activationEvents: ['onWalkthrough:firstQuery']
    }));
    fs.writeFileSync(path.join(observer, 'index.cjs'), 'exports.activate = () => {};');

    const executable = await downloadAndUnzipVSCode(version);
    const isolation = ['--user-data-dir=' + profile, '--extensions-dir=' + extensions];
    await cli(executable, version, [...isolation, '--install-extension', archive, '--force']);
    const installed = await cli(executable, version, [...isolation, '--list-extensions', '--show-versions']);
    const expected = require('../package.json').version;
    assert.ok(installed.split(/\r?\n/).includes('chimaek.dbunny@' + expected));
    console.log('Installed sample VSIX in ' + root);

    for (const phase of ['first', 'reopen']) {
        const workspace = path.join(root, 'workspace-' + phase);
        fs.mkdirSync(workspace, { recursive: true });
        const resultPath = path.join(root, phase + '.json');
        const observe = phase === 'first' && process.env.DBUNNY_SAMPLE_OBSERVE === '1';
        const result = spawnSync(executable, [
            ...isolation, '--extensionDevelopmentPath=' + harness,
            '--extensionDevelopmentPath=' + observer,
            '--new-window', '--skip-welcome', '--skip-release-notes',
            '--disable-workspace-trust', workspace
        ], {
            env: { ...process.env, DBUNNY_SAMPLE_RUN: root, DBUNNY_SAMPLE_PHASE: phase, DBUNNY_SAMPLE_VERSION: expected },
            stdio: 'inherit', timeout: 240000, windowsHide: !observe
        });
        if (result.error) { throw result.error; }
        assert.equal(result.status, 0, 'Isolated VS Code must exit cleanly');
        const report = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
        assert.ok(report.passed, report.error);
        assert.ok(fs.existsSync(path.join(profile, 'User', 'globalStorage', 'state.vscdb')));
        console.log('PASS installed sample ' + phase + ': ' + report.evidence);
    }
    console.log('PASS sample VSIX persistence (' + version + ')');
}

async function main() {
    const archive = path.resolve(process.argv[2] || 'dbunny.vsix');
    assert.ok(fs.existsSync(archive), 'Build or retrieve the VSIX before testing');
    for (const version of getTestVersions()) {
        await verifyInstall(archive, version);
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
