// Copy the compiled contracts' ABIs into the app.
import fs from 'node:fs';
for (const [name, file] of [['SealedNotes', 'abi'], ['SealedStock', 'stock-abi']])
  fs.writeFileSync(new URL(`../web/src/${file}.json`, import.meta.url), JSON.stringify(JSON.parse(fs.readFileSync(`/data/sealed/out/${name}.sol/${name}.json`, 'utf8')).abi, null, 1));
