import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;

function cliPath(): string {
  return vscode.workspace.getConfiguration("shrike").get<string>("cliPath", "shrike");
}

function terminal(): vscode.Terminal {
  const existing = vscode.window.terminals.find((item) => item.name === "Shrike");
  return existing ?? vscode.window.createTerminal("Shrike");
}

export function activate(context: vscode.ExtensionContext): void {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  const command = cliPath();
  const serverOptions: ServerOptions = {
    command,
    args: ["lsp"],
    options: { cwd: root },
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "typescript" }, { scheme: "file", language: "typescriptreact" }],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher("**/*.{ts,tsx,js,jsx,css,scss}"),
    },
  };
  client = new LanguageClient("shrike", "Shrike", serverOptions, clientOptions);
  void client.start();

  context.subscriptions.push(
    vscode.commands.registerCommand("shrike.explain", (candidate: unknown) => {
      if (typeof candidate !== "string" || candidate.length === 0) {
        void vscode.window.showWarningMessage("Shrike: no candidate id was provided.");
        return;
      }
      const run = terminal();
      run.show();
      run.sendText(`${command} explain ${JSON.stringify(candidate)}`);
    }),
    vscode.commands.registerCommand("shrike.clean", (subject: unknown) => {
      if (typeof subject !== "string" || subject.length === 0) {
        void vscode.window.showWarningMessage("Shrike: no cleanup subject was provided.");
        return;
      }
      const run = terminal();
      run.show();
      run.sendText(`${command} clean --all --dry-run`);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("shrike.cliPath")) {
        void vscode.window.showInformationMessage("Shrike: reload the window to use the new CLI path.");
      }
    }),
    new vscode.Disposable(() => {
      void client?.stop();
    }),
  );
}

export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
