import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Extension Test Suite', () => {

    test('Extension should be present', () => {
        assert.ok(vscode.extensions.getExtension('chimaek.dbunny'));
    });

    test('Commands should be registered', async () => {
        await vscode.extensions.getExtension('chimaek.dbunny')!.activate();
        const commands = await vscode.commands.getCommands(true);

        assert.ok(commands.includes('dbunny.addConnection'));
        assert.ok(commands.includes('dbunny.openWalkthrough'));
        assert.ok(commands.includes('dbunny.editConnection'));
        assert.ok(commands.includes('dbunny.deleteConnection'));
        assert.ok(commands.includes('dbunny.connect'));
        assert.ok(commands.includes('dbunny.disconnect'));
        assert.ok(commands.includes('dbunny.executeQuery'));
        assert.ok(commands.includes('dbunny.newQuery'));
        assert.ok(commands.includes('dbunny.refreshConnection'));
    });

    test('registers three first-query steps with explicit completion conditions', async () => {
        const extension = vscode.extensions.getExtension('chimaek.dbunny')!;
        await extension.activate();
        const guide = extension.packageJSON.contributes.walkthroughs.find(
            (item: { id: string }) => item.id === 'firstQuery'
        );
        assert.ok(guide);
        assert.deepEqual(guide.steps.map((step: { id: string }) => step.id), ['openSample', 'runQuery', 'checkResults']);
        assert.ok(guide.steps[0].description.includes('(command:dbunny.openSampleDatabase)'));
        for (const step of guide.steps) {
            assert.equal(step.completionEvents.length, 1);
            assert.match(step.completionEvents[0], /^onContext:dbunny\.walkthrough\./);
        }
    });
});
