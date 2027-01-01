/** Low-specificity defaults shared by DBunny panels. Panel styles own the layout. */
export const workbenchStyle = `
    :root {
        --dbunny-divider: var(--vscode-panel-border, var(--vscode-contrastBorder, #80808055));
        --dbunny-surface: var(--vscode-editorWidget-background, var(--vscode-editor-background));
        --dbunny-muted: var(--vscode-descriptionForeground, var(--vscode-foreground));
    }
    :where(body) { font-family: var(--vscode-font-family); color: var(--vscode-foreground); }
    :where(body > .header, body > header, body > .toolbar) { min-width: 0; flex-wrap: wrap; }
    :where(h1, h2, h3, .header-title, .section-title) { text-wrap: pretty; overflow-wrap: anywhere; }
    :where(input, select, button, textarea) { font: inherit; }
    :where(button, .btn, .toolbar-btn, .btn-primary, .btn-secondary) {
        border-radius: 4px; border: 1px solid var(--vscode-contrastBorder, transparent);
    }
    :where(input[type=checkbox], input[type=radio]) { accent-color: var(--vscode-button-background); }
    :where(th, td, .stat-value, .metric-value) { font-variant-numeric: tabular-nums; }
    :where(pre, code, kbd) { font-family: var(--vscode-editor-font-family, monospace); }
    :is(button, a[href], summary, input, textarea, select, [tabindex]):focus-visible {
        outline: 2px solid var(--vscode-focusBorder); outline-offset: 1px;
    }
    @media (forced-colors: active) {
        button, input, select, textarea { border: 1px solid ButtonText; }
    }
    @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { transition-duration: 0s !important; animation-duration: .01ms !important; animation-iteration-count: 1 !important; }
    }
`;
