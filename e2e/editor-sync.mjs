/** Two real editor clients against a temporary Windows-format file; no live project edits. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import puppeteer from 'puppeteer-core';
import { startTestServer } from '../server/test/helpers/testServer.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const chrome = process.env.CHROME_PATH ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].find(p => fs.existsSync(p));
if (!chrome) throw new Error('Set CHROME_PATH.');
const initial = '# Windows document\r\n\r\nA hybrid IDE\r\nOther people edit together\r\nline five\r\n';
const canonical = s => s.replace(/\r\n?/g, '\n');
let ctx, vite, browser; let checks = 0;
const check = (condition, message) => { assert.ok(condition, message); checks++; console.log('PASS ' + message); };
try {
  ctx = await startTestServer({ files: { 'notes.md': initial } });
  const entry = [
    "import React from 'react';",
    "import {createRoot} from 'react-dom/client';",
    "import {EditorPane} from '/src/components/EditorPane.tsx';",
    "import {monaco} from '/src/lib/monaco.ts';",
    "window.state = {status: {}, presence: [], errors: [], sockets: [], offline: false};",
    "const NativeSocket = window.WebSocket; window.WebSocket = class extends NativeSocket {constructor(url, protocols) {if(state.offline) throw new Error(\'Simulated offline network\'); super(url, protocols); state.sockets.push(this);}};",
    "const noop = () => {};",
    "const props = " + JSON.stringify({token: ctx.token, roomId: ctx.config.roomId, path: 'notes.md', active: true, readOnly: false, suggestionsEnabled: false}) + ";",
    "Object.assign(props, {onStatus: (_, value) => state.status=value, onPresence: (_, value) => state.presence=value, onCursor: (_, value) => state.cursor=value, onFatal: (_, message) => state.errors.push(message), onToast: noop, registerContent: (_, getter) => {state.content=getter}});",
    "createRoot(document.getElementById('root')).render(React.createElement(EditorPane, props));",
    "const model = () => monaco.editor.getModels().find(m => m.uri.path.endsWith('/notes.md'));",
    "window.read = () => ({model: model()?.getValue(), text: state.content?.(), eol: model()?.getEOL(), lines: model()?.getLineCount()});",
    "window.insert = (line, column, text) => model().applyEdits([{range: new monaco.Range(line,column,line,column), text}]);",
    "window.append = text => { const m=model(); insert(m.getLineCount(), m.getLineMaxColumn(m.getLineCount()), text); };",
    "window.remove = (line, from, to) => model().applyEdits([{range:new monaco.Range(line,from,line,to),text:''}]);",
  ].join('\n');
  vite = await createServer({
    configFile: false, root: path.join(repo, 'client'), logLevel: 'error',
    plugins: [react(), {
      name: 'editor-sync-fixture',
      resolveId(id) { if (id === '/__editor_sync_entry__.js') return '\0editor-sync-entry.js'; },
      load(id) { if (id === '\0editor-sync-entry.js') return entry; },
      configureServer(server) { server.middlewares.use('/__editor_sync__', async (_req,res) => {
        const html = '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body,#root,.editorPane{height:100%;margin:0}.editorPane{position:relative}</style></head><body><div id="root"></div><script type="module" src="/__editor_sync_entry__.js"></script></body></html>';
        res.setHeader('Content-Type', 'text/html'); res.end(await server.transformIndexHtml('/__editor_sync__', html));
      }); },
    }],
    server: {host: '127.0.0.1', port: 0, proxy: {'/ws': {target: ctx.wsBase, ws: true}, '/api': {target: ctx.base}}},
    worker: {format: 'es'},
  });
  await vite.listen(); const port = vite.httpServer.address().port; const url = 'http://127.0.0.1:' + port + '/__editor_sync__';
  browser = await puppeteer.launch({executablePath: chrome, headless: true, args:['--no-first-run','--no-default-browser-check']});
  const errors = []; const desktop = await (await browser.createBrowserContext()).newPage(); const mobile = await (await browser.createBrowserContext()).newPage();
  await desktop.setViewport({width: 1400, height: 900}); await mobile.setViewport({width: 390,height:844,isMobile:true,hasTouch:true});
  await mobile.setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36');
  for (const page of [desktop,mobile]) { page.on('pageerror', e => errors.push(e.message)); await page.goto(url); await page.waitForFunction(() => window.read?.().text?.includes('line five'), {timeout:60000}); }
  const equal = async expected => {
    await Promise.all([desktop,mobile].map(page => page.waitForFunction(expected => {
      const s=read(); return s.model===s.text && s.model===expected;
    }, {timeout:10000}, expected)));
  };
  const before = await desktop.evaluate(() => read());
  check(before.model === before.text, 'Monaco and shared text agree for Windows line endings: ' + JSON.stringify(before));
  const mobileBefore = await mobile.evaluate(() => read());
  check(mobileBefore.model === mobileBefore.text, 'Android Monaco and shared text agree: ' + JSON.stringify(mobileBefore));
  await equal(canonical(initial)); check(true, 'desktop and mobile load exactly the same lines');
  check(fs.readFileSync(path.join(ctx.root,'notes.md'),'utf8') === initial, 'opening the document preserves the original file bytes');
  await desktop.evaluate(() => insert(4, 7, 'DESKTOP-')); await equal(canonical(initial).replace('Other people','Other DESKTOP-people'));
  check(true, 'a desktop edit after several Windows newlines lands at the correct mobile position');
  await mobile.evaluate(() => insert(3, 3, '\nMOBILE\n')); const expected = canonical(initial).replace('Other people','Other DESKTOP-people').replace('A hybrid','A \nMOBILE\nhybrid');
  await equal(expected); check(true, 'mobile multiline edits preserve all content and blank lines on both devices');
  await mobile.evaluate(() => remove(6, 7, 15)); await equal(expected.replace('DESKTOP-',''));
  check(true, 'mobile deletes remove the intended characters on both devices');
  await Promise.all([desktop.evaluate(() => append('desktop tail\n')), mobile.evaluate(() => append('mobile tail\n'))]);
  await desktop.waitForFunction(() => read().text.includes('desktop tail') && read().text.includes('mobile tail'));
  const merged = (await desktop.evaluate(() => read())).text; await equal(merged);
  check(true, 'simultaneous edits converge without losing either side');
  await desktop.waitForFunction(() => state.status.save === 'saved');
  await new Promise(resolve => setTimeout(resolve, 200));
  check(fs.readFileSync(path.join(ctx.root,'notes.md'),'utf8') === merged.replaceAll('\n','\r\n'), 'saving retains Windows CRLF on disk');
  await mobile.reload(); await mobile.waitForFunction(() => window.read?.().text?.includes('mobile tail'), {timeout:60000}); await equal(merged);
  check(true, 'reloading the mobile client restores the same shared document');
  const external = '# external\r\n\r\nline three\r\nline four\r\n';
  fs.writeFileSync(path.join(ctx.root,'notes.md'),external); await equal(canonical(external));
  await mobile.evaluate(() => insert(4,6,'MOBILE-')); const afterExternal=canonical(external).replace('line four','line MOBILE-four'); await equal(afterExternal);
  await mobile.waitForFunction(() => state.status.save==='saved'); await new Promise(resolve => setTimeout(resolve,200));
  check(fs.readFileSync(path.join(ctx.root,'notes.md'),'utf8') === afterExternal.replaceAll('\n','\r\n'), 'external Windows edits and subsequent mobile edits retain matching offsets and file format');
  const lf = '# unix\n\nthird line\n'; fs.writeFileSync(path.join(ctx.root,'notes.md'),lf); await equal(lf);
  await desktop.evaluate(() => append('LF tail\n')); await equal(lf+'LF tail\n'); await desktop.waitForFunction(() => state.status.save==='saved'); await new Promise(resolve => setTimeout(resolve,200));
  check(fs.readFileSync(path.join(ctx.root,'notes.md'),'utf8') === lf+'LF tail\n', 'an external switch to LF is preserved on the next save');
  await mobile.evaluate(() => { state.offline=true; state.sockets.forEach(socket => socket.close(1000, 'Test disconnect')); });
  await mobile.waitForFunction(() => state.status.connection==='reconnecting');
  await mobile.evaluate(() => append('offline mobile\n'));
  check(await mobile.evaluate(() => state.status.connection==='reconnecting' && state.status.save==='saving'), 'offline edits keep reconnecting and pending-save status instead of falsely reporting synced');
  await mobile.evaluate(() => { state.offline=false; window.dispatchEvent(new Event('online')); });
  await mobile.waitForFunction(() => state.status.connection==='synced');
  const reconnected = (await mobile.evaluate(() => read())).text; await equal(reconnected);
  check(reconnected.includes('offline mobile'), 'offline mobile edits merge after reconnecting');
  await mobile.waitForFunction(() => state.status.save==='saved');
  check(errors.length===0, 'no uncaught browser errors: ' + errors.join('; ')); console.log(checks+'/'+checks+' checks passed');
} finally {
  await browser?.close(); await vite?.close(); await ctx?.cleanup();
}
