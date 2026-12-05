"use strict";
/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const path = require("path");
const vscode_1 = require("vscode");
const node_1 = require("vscode-languageclient/node");
let client;
function activate(context) {
    // The server runs under an external node: it loads a native module
    // (tree-sitter) built for that node, which VS Code's own runtime may not load.
    const serverModule = context.asAbsolutePath(path.join('server', 'out', 'server.js'));
    const config = vscode_1.workspace.getConfiguration('pgLens');
    const node = config.get('nodePath') || 'node';
    const serverOptions = {
        run: { command: node, args: [serverModule, '--stdio'], transport: node_1.TransportKind.stdio },
        debug: { command: node, args: ['--inspect=6009', serverModule, '--stdio'], transport: node_1.TransportKind.stdio },
    };
    const manifests = config.get('manifests') ?? [];
    const clientOptions = {
        documentSelector: [{ scheme: 'file', language: 'sql' }],
        // .pglens.json at the workspace root takes precedence over this
        initializationOptions: manifests.length ? { manifests } : {},
        synchronize: {
            fileEvents: [
                vscode_1.workspace.createFileSystemWatcher('**/*.sql'),
                vscode_1.workspace.createFileSystemWatcher('**/.pglens.json'),
                vscode_1.workspace.createFileSystemWatcher('**/*.conf'),
            ],
        },
    };
    // Create the language client and start the client.
    client = new node_1.LanguageClient('pgLens', 'PG Lens', serverOptions, clientOptions);
    // Start the client. This will also launch the server
    client.start();
}
function deactivate() {
    if (!client) {
        return undefined;
    }
    return client.stop();
}
//# sourceMappingURL=extension.js.map