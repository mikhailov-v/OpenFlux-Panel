import { prepareRestore } from './core/restore.js';
const [stage, target] = process.argv.slice(2);
if (!stage || !target || process.argv.length !== 4) throw Error('Expected staging directory and installation root');
const result = prepareRestore(stage, target);
console.log(`Проверено нод — ${result.nodes}, аккаунтов — ${result.accounts}.`);
if (result.missing.length) console.log('Перед запуском установите движки ' + result.missing.join(', '));
