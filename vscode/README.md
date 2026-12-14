# Kanmuru for VS Code

Kanmuru in a side panel: type a goal, watch the agents work, answer their questions with a click.

- Open it from the Kanmuru icon in the activity bar, or **Kanmuru: Open in New Tab**. `Ctrl+Alt+K` jumps to the input.
- `Shift+Tab` changes mode, `/` lists commands, `Esc` stops.
- Paste or drop a picture to attach it. Claude models can see it; many free models cannot.
- Changed files open side by side. **Merge into my branch** is `/take`.

It runs the Kanmuru you installed with `npm link`, so it needs Node 24.2 or newer. If your tests need environment variables, set `kanmuru.env` in your user settings.

## Install from this folder

```
npx --yes @vscode/vsce package --skip-license --allow-missing-repository
code --install-extension kanmuru-vscode-0.1.0.vsix
```
