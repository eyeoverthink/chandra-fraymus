// Child process for test/agents-r21-phi.test.js: seals a ~150 KB, 1,600-visit note and prints { bytes, ms, leftMRN, maxRssMB }.
import { createPhiSeal } from '../../server/privacy/phi-seal.js';
const note = Array.from({ length: 1600 }, (_, i) => `Visit ${i}: Patient Rowan Abernathy MRN ${2000000 + i}, phone (555) 301-${String(i % 10000).padStart(4, '0')}, BP 128/84, lisinopril 10 mg.`).join('\n');
const t0 = performance.now(), c0 = process.cpuUsage();
const out = createPhiSeal({ mode: 'phi' }).sealMessages([{ role: 'user', content: note }]);
const ms = Math.round(performance.now() - t0); const cu = process.cpuUsage(c0); const cpuMs = Math.round((cu.user + cu.system) / 1000);
const sealed = out.find(m => m.role === 'user').content;
console.log(JSON.stringify({ bytes: note.length, ms, cpuMs, leftMRN: (sealed.match(/MRN \d{7}/g) || []).length, maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024) }));
