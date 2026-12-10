// Ollama decodes a tool's `parameters` into Go structs: a property's `required` must not be a boolean (that is JSON
// Schema draft 3; draft 4+ lists required names on the parent object), and `enum` must be an array. One bad tool made
// home's Ollama answer 400 "cannot unmarshal bool into ... parameters.properties.required" for every request carrying
// it, and the pool marked the host resting (gauntlet r15). Every /api/chat body with tools passes through here.

function fixSchema(node, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 12) return node;
  const out = { ...node };
  if (out.enum !== undefined && !Array.isArray(out.enum)) delete out.enum;
  if (typeof out.required === 'boolean') delete out.required;   // lifted into the parent below
  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const props = {}, lifted = [];
    for (const [k, v] of Object.entries(out.properties)) {
      if (v && typeof v === 'object' && v.required === true) lifted.push(k);
      props[k] = fixSchema(v, depth + 1);
    }
    out.properties = props;
    const names = Array.isArray(node.required) ? node.required.filter(n => typeof n === 'string') : [];
    const merged = [...new Set([...names, ...lifted])].filter(n => n in props);
    if (merged.length) out.required = merged; else delete out.required;
  }
  if (out.items) out.items = fixSchema(out.items, depth + 1);
  return out;
}

/** Tools safe for Ollama's decoder; the same array (unchanged) when nothing needed fixing. */
export function ollamaSafeTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return tools;
  let changed = false;
  const fixed = tools.map(t => {
    const params = t?.function?.parameters;
    if (!params || typeof params !== 'object') return t;
    const next = fixSchema(params);
    if (JSON.stringify(next) === JSON.stringify(params)) return t;
    changed = true;
    return { ...t, function: { ...t.function, parameters: next } };
  });
  return changed ? fixed : tools;
}
