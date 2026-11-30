import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createDesktopWebPreferences } from '../src/desktop/desktopRuntimeSecurity.js';
import { MULTIPLAYER_IPC } from '../src/multiplayer/multiplayerSchemas.js';
import {
  applyDesktopContentSecurityPolicyHeader,
  DESKTOP_RENDERER_CSP
} from '../apps/desktop/main/ipc/cspPolicy.js';
import { MAIN_WINDOW_SIDE_EFFECT_CHANNELS } from '../apps/desktop/main/ipc/sideEffectChannels.js';

function listCraftDeckIpcRegistrations() {
  const dir = path.resolve('apps/desktop/main/ipc');
  const files = fs.readdirSync(dir).filter((f) => /Ipc\.ts$/.test(f)).sort();
  const out: Array<{ file: string; method: 'handle' | 'on'; literal?: string; handlerText: string }> = [];

  for (const file of files) {
    const fullPath = path.join(dir, file);
    const source = fs.readFileSync(fullPath, 'utf8');
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(ast) === 'ipcMain'
        && (node.expression.name.text === 'handle' || node.expression.name.text === 'on')
        && node.arguments.length >= 2
      ) {
        const [channel, handler] = node.arguments;
        let literal = ts.isStringLiteral(channel!) ? channel.text : undefined;
        if (
          !literal
          && ts.isPropertyAccessExpression(channel!)
          && channel.expression.getText(ast) === 'MULTIPLAYER_IPC'
        ) {
          const mapped = (MULTIPLAYER_IPC as Record<string, string>)[channel.name.text];
          if (typeof mapped === 'string') literal = mapped;
        }
        out.push({
          file,
          method: node.expression.name.text,
          literal,
          handlerText: handler!.getText(ast)
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return out;
}

describe('CraftDeck IPC trust & CSP security contract', () => {
  it('enables sandbox and emits a strict CSP without unsafe scripts', () => {
    expect(createDesktopWebPreferences('/trusted/preload.cjs').sandbox).toBe(true);
    expect(DESKTOP_RENDERER_CSP).toContain("default-src 'self'");
    expect(DESKTOP_RENDERER_CSP).toContain("script-src 'self'");
    expect(DESKTOP_RENDERER_CSP).toContain("object-src 'none'");
    expect(applyDesktopContentSecurityPolicyHeader({})['Content-Security-Policy']).toEqual([
      DESKTOP_RENDERER_CSP
    ]);
  });

  it('guards every side-effect channel with a main-window trusted frame check', () => {
    const registrations = listCraftDeckIpcRegistrations();
    const trustPattern = /\b(requireTrustedMainWindowFrame|withTrustedMainWindowIpcResult)\(/;
    for (const channel of MAIN_WINDOW_SIDE_EFFECT_CHANNELS) {
      const handleMatches = registrations.filter((r) => r.method === 'handle' && r.literal === channel);
      expect(handleMatches, channel).toHaveLength(1);
      const allMatches = registrations.filter((r) => r.literal === channel);
      for (const m of allMatches) {
        expect(trustPattern.test(m.handlerText), `${channel} missing trust gate`).toBe(true);
      }
    }
  });
});
