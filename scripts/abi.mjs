// Copy the compiled contracts' ABIs into the app.
import fs from 'node:fs';
import { abi, artifact } from './lib.mjs';
const write = (file, value) => fs.writeFileSync(new URL(`../web/src/${file}.json`, import.meta.url), JSON.stringify(value, null, 1));
write('abi', abi());
write('stock-abi', artifact('SealedStock').abi);
write('pool-abi', artifact('SealedPool').abi);
