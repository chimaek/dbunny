import * as vscode from 'vscode';
import { toSafeConnectionError, type ConnectionErrorKind } from './connectionError';
import type { I18n } from './i18n';

export class ConnectionAttemptError extends Error {
    constructor(readonly kind: ConnectionErrorKind, message: string) {
        super(message);
    }
}

export class ConnectionDiagnostics implements vscode.Disposable {
    private output: vscode.OutputChannel | undefined;
    private disposed = false;

    constructor(private readonly i18n: I18n) {}

    recordFailure(error: unknown): ConnectionAttemptError {
        const { kind } = toSafeConnectionError(error);
        if (!this.disposed) {
            this.output ??= vscode.window.createOutputChannel('DBunny Diagnostics');
            this.output.appendLine(`${new Date().toISOString()} stage=connect reason=${kind}`);
        }
        return new ConnectionAttemptError(kind, this.i18n.t(`connection.testError.${kind}`));
    }

    showFailure(error: unknown): void {
        if (this.disposed) { return; }
        const detail = error instanceof Error ? error.message : this.i18n.t('connection.testError.unknown');
        const message = this.i18n.t('messages.connectionFailed', { error: detail });
        if (!(error instanceof ConnectionAttemptError)) {
            void vscode.window.showErrorMessage(message);
            return;
        }

        const action = this.i18n.t('messages.viewDiagnostics');
        void vscode.window.showErrorMessage(message, action).then(choice => {
            if (choice === action) { this.output?.show(); }
        });
    }

    dispose(): void {
        this.disposed = true;
        this.output?.dispose();
        this.output = undefined;
    }
}
