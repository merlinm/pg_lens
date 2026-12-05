/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as path from 'path';
import { workspace, ExtensionContext } from 'vscode';

import {
	LanguageClient,
	LanguageClientOptions,
	ServerOptions,
	TransportKind
} from 'vscode-languageclient/node';

let client: LanguageClient;

export function activate(context: ExtensionContext) {
	// The server runs under an external node: it loads a native module
	// (tree-sitter) built for that node, which VS Code's own runtime may not load.
	const serverModule = context.asAbsolutePath(
		path.join('server', 'out', 'server.js')
	);
	const config = workspace.getConfiguration('pgLens');
	const node = config.get<string>('nodePath') || 'node';
	const serverOptions: ServerOptions = {
		run: { command: node, args: [serverModule, '--stdio'], transport: TransportKind.stdio },
		debug: { command: node, args: ['--inspect=6009', serverModule, '--stdio'], transport: TransportKind.stdio },
	};

	const manifests = config.get<string[]>('manifests') ?? [];
	const clientOptions: LanguageClientOptions = {
		documentSelector: [{ scheme: 'file', language: 'sql' }],
		// .pglens.json at the workspace root takes precedence over this
		initializationOptions: manifests.length ? { manifests } : {},
		synchronize: {
			fileEvents: [
				workspace.createFileSystemWatcher('**/*.sql'),
				workspace.createFileSystemWatcher('**/.pglens.json'),
				workspace.createFileSystemWatcher('**/*.conf'),
			],
		},
	};

	// Create the language client and start the client.
	client = new LanguageClient(
		'pgLens',
		'PG Lens',
		serverOptions,
		clientOptions
	);

	// Start the client. This will also launch the server
	client.start();

}	

export function deactivate(): Thenable<void> | undefined {
	if (!client) {
		return undefined;
	}
	return client.stop();
}
