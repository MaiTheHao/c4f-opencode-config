import { Plugin } from '@opencode/plugin';
import { activatePlugin } from './src/singleton.js';

export async function setup(ctx, options = {}) {
  return activatePlugin(ctx, options);
}

export default Plugin.define({
  id: 'opencode-mcp',
  setup: (ctx) => setup(ctx),
});
