import test from 'node:test';
import assert from 'node:assert/strict';
import { ollamaSafeTools } from '../server/intelligence/tool-schema.js';

const tool = (parameters) => ({ type: 'function', function: { name: 't', description: 'd', parameters } });

test('a boolean required on a property moves into the parent required list', () => {
  const [t] = ollamaSafeTools([tool({ type: 'object', properties: { action: { type: 'string', required: true }, extra: { type: 'object', required: false } } })]);
  const p = t.function.parameters;
  assert.deepEqual(p.required, ['action']);
  assert.equal('required' in p.properties.action, false);
  assert.equal('required' in p.properties.extra, false);
});

test('a string enum is dropped; array enums and existing required names stay', () => {
  const [t] = ollamaSafeTools([tool({ type: 'object', required: ['b'], properties: { a: { type: 'string', required: true, enum: 'see LIST' }, b: { type: 'string', enum: ['x', 'y'] } } })]);
  const p = t.function.parameters;
  assert.deepEqual(p.required.sort(), ['a', 'b']);
  assert.equal('enum' in p.properties.a, false);
  assert.deepEqual(p.properties.b.enum, ['x', 'y']);
});

test('nested objects and array items are fixed too; required names not in properties are dropped', () => {
  const [t] = ollamaSafeTools([tool({ type: 'object', required: ['ghost'], properties: { list: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', required: true } } } } } })]);
  const p = t.function.parameters;
  assert.equal('required' in p, false);
  assert.deepEqual(p.properties.list.items.required, ['id']);
});

test('valid tools come back as the very same array (no copy, no change)', () => {
  const tools = [tool({ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] })];
  assert.equal(ollamaSafeTools(tools), tools);
  assert.equal(ollamaSafeTools([]).length, 0);
  assert.equal(ollamaSafeTools(undefined), undefined);
});

test('the serialized body has no boolean required anywhere (what Ollama rejected with 400)', () => {
  const out = ollamaSafeTools([tool({ type: 'object', properties: { model_name: { type: 'string', required: true }, modelfile: { type: 'string', required: true }, target: { type: 'string', default: 'vps' } } })]);
  assert.doesNotMatch(JSON.stringify(out), /"required":(true|false)/);
});
