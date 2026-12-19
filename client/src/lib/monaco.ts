import * as monaco from 'monaco-editor';
import { loader } from '@monaco-editor/react';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

// Bundled locally: the editor must work on a LAN with no internet access.
self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    switch (label) {
      case 'json':
        return new JsonWorker();
      case 'css':
      case 'scss':
      case 'less':
        return new CssWorker();
      case 'html':
      case 'handlebars':
      case 'razor':
        return new HtmlWorker();
      case 'typescript':
      case 'javascript':
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

loader.config({ monaco });

monaco.editor.defineTheme('codepair', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: 'c2b7b6', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'f69797' },
    { token: 'string', foreground: 'f8fab4' },
    { token: 'number', foreground: 'ffc7a7' },
    { token: 'type', foreground: 'a8dce5' },
    { token: 'function', foreground: 'fee2ad' },
    { token: 'variable', foreground: 'fff7ec' },
  ],
  colors: {
    'editor.background': '#26232a',
    'editor.foreground': '#fff7ec',
    'editorLineNumber.foreground': '#a8999e',
    'editorLineNumber.activeForeground': '#e6dcd5',
    'editorCursor.foreground': '#f08787',
    'editor.selectionBackground': '#63454d',
    'editor.inactiveSelectionBackground': '#4c383e',
    'editor.lineHighlightBackground': '#302c34',
    'editorIndentGuide.background1': '#443d47',
    'editorIndentGuide.activeBackground1': '#635864',
    'editorWidget.background': '#302c34',
    'editorWidget.border': '#635864',
    'editorSuggestWidget.background': '#302c34',
    'editorSuggestWidget.selectedBackground': '#584248',
    'editorHoverWidget.background': '#302c34',
    'editorBracketMatch.background': '#4c383e',
    'editorBracketMatch.border': '#f08787',
    'scrollbarSlider.background': '#63586488',
    'scrollbarSlider.hoverBackground': '#a8999e88',
    'minimap.background': '#26232a',
  },
});

monaco.editor.defineTheme('codepair-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '746169', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'a12e47' },
    { token: 'string', foreground: '596218' },
    { token: 'number', foreground: '934326' },
    { token: 'type', foreground: '275c6a' },
    { token: 'function', foreground: '825008' },
    { token: 'variable', foreground: '302329' },
  ],
  colors: {
    'editor.background': '#fffefb', 'editor.foreground': '#302329',
    'editor.selectionBackground': '#ffc7a7', 'editor.lineHighlightBackground': '#fff6e8',
    'editorCursor.foreground': '#9b3549', 'editorLineNumber.foreground': '#826b71',
    'editorLineNumber.activeForeground': '#80273c', 'editorBracketMatch.background': '#f8fab4',
    'editorBracketMatch.border': '#a67d3e', 'editorSuggestWidget.selectedBackground': '#fee2ad',
    'editorSuggestWidget.selectedForeground': '#302329', 'minimap.background': '#fffefb',
  },
});

const compilerOptions = {
  target: monaco.languages.typescript.ScriptTarget.ES2020,
  allowJs: true,
  checkJs: false,
  jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
  moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
  module: monaco.languages.typescript.ModuleKind.ESNext,
  allowNonTsExtensions: true,
  esModuleInterop: true,
};

monaco.languages.typescript.typescriptDefaults.setCompilerOptions(compilerOptions);
monaco.languages.typescript.javascriptDefaults.setCompilerOptions(compilerOptions);
// Show syntax/semantic diagnostics but ignore "unused" noise for a scratch IDE.
const diagnostics = {
  noSemanticValidation: false,
  noSyntaxValidation: false,
  diagnosticCodesToIgnore: [6133, 6192, 6196, 80001],
};
monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions(diagnostics);
monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions(diagnostics);

export const MONACO_THEME = 'codepair';
export { monaco };
