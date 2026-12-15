/**
 * HTTP provider: any media API described by a recipe (recipe.js). The instance names a recipe file under
 * config/media-recipes/ (CHANDRA_MEDIA_RECIPES_DIR) holding { <capability>: recipe }, or carries `recipes` inline.
 * The key comes from the instance's `keyEnv` variable, on the server only.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { runRecipe, varsFor } from '../recipe.js';
import { keyFor } from '../secrets.js';
import { KIND_OF } from '../fetch-safe.js';

const recipesDir = () => resolve(process.env.CHANDRA_MEDIA_RECIPES_DIR || 'config/media-recipes');

/** The recipes of an instance, or throws (path outside the recipes folder, unreadable file). */
export function recipesOf(instance) {
  if (instance.recipes && typeof instance.recipes === 'object') return instance.recipes;
  if (!instance.recipe) throw new Error('no recipe configured');
  const root = recipesDir();
  const p = resolve(root, String(instance.recipe));
  if (!existsSync(p)) throw new Error('recipe file missing');
  const real = realpathSync(p), realRoot = realpathSync(root);
  if (!real.startsWith(realRoot + sep)) throw new Error('recipe file is outside the recipes folder');
  return JSON.parse(readFileSync(real, 'utf8'));
}

const http = {
  capabilities: i => i.capabilities ?? (() => { try { return Object.keys(recipesOf(i)).filter(k => !k.startsWith('_')); } catch { return []; } })(),

  async status(i) {
    let recipes;
    try { recipes = recipesOf(i); } catch (e) { return { ready: false, why: e.message.includes('outside') ? 'recipe file is outside the recipes folder' : 'recipe missing or unreadable' }; }
    if (!Object.keys(recipes).length) return { ready: false, why: 'recipe has no steps' };
    if (i.keyEnv && !keyFor(i)) return { ready: false, why: 'its key is not set in .env' };
    return { ready: true, why: '' };
  },

  async run(i, capability, input, ctx) {
    const recipe = recipesOf(i)[capability];
    if (!recipe) throw new Error(`this provider has no recipe for ${capability}`);
    const vars = await varsFor(input, keyFor(i), { readFile: readFileSync });
    return runRecipe(recipe, vars, { outDir: ctx.outDir, kind: KIND_OF[capability], onProgress: ctx.onProgress, signal: ctx.signal });
  },
};

export default http;
