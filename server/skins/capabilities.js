// Capability registry for skins. A skin names capabilities (step.use, gate.use, and model.rubric for model gates);
// the host registers the functions. A skin can never bring code of its own.
const registry = new Map();

export function registerCapability(name, fn) {
  if (typeof name !== 'string' || !name) throw new Error('capability name required');
  if (typeof fn !== 'function') throw new Error(`capability ${name} must be a function`);
  registry.set(name, fn);
}
export const getCapability = name => registry.get(name);
export const capabilityNames = () => new Set(registry.keys());
