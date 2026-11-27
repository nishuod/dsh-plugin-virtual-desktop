const fs=require('fs');const p='D:/deepseek/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js';const s=fs.readFileSync(p,'utf8');
for(const name of ['async function prepareImages','function serialize(','async function prepareFileIds']){const at=s.indexOf(name);console.log(s.slice(at,at+4100));}
