// scan-leaks.mjs v2 — fail-closed. Ищет значения секретов из .env по файлам.
// Выводит ТОЛЬКО имя ключа + путь. Никогда не печатает значения.
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, relative } from 'node:path';
const ROOT = process.cwd();
const SECRET_NAMES = ['GITHUB_TOKEN','RAILWAY_TOKEN','CLOUDFLARE_API_TOKEN','COMPOSIO_API_KEY','SUPABASE_ANON_KEY','CONTEXT7_API_KEY','TAVILY_API_KEY','OPENROUTER_API_KEY','DEEPSEEK_API_KEY'];
const env = {};
if (existsSync(join(ROOT,'.env'))) for (const line of readFileSync(join(ROOT,'.env'),'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g,'');
}
const needles = SECRET_NAMES.filter(n=>env[n]&&env[n].length>=8).map(n=>({name:n,val:env[n]}));
if (!needles.length){ console.log('NO_SECRET_VALUES_IN_ENV'); process.exit(0); }
const SKIP_DIRS = new Set(['node_modules','.git']);
function walk(dir,out){ for(const e of readdirSync(dir,{withFileTypes:true})){ if(SKIP_DIRS.has(e.name))continue; const p=join(dir,e.name); if(e.isDirectory())walk(p,out); else out.push(p);} return out; }
const mode = process.argv[2]||'diff';
let files=[], missing=[];
if(mode==='diff') files=execSync('git diff --name-only main...HEAD',{encoding:'utf8'}).split('\n').filter(Boolean).map(f=>join(ROOT,f));
else if(mode==='tracked') files=execSync('git ls-files',{encoding:'utf8'}).split('\n').filter(Boolean).map(f=>join(ROOT,f));
else if(mode==='dir'){ const d=join(ROOT,process.argv[3]||'.'); if(!existsSync(d)){console.log('ERROR: dir not found -> '+process.argv[3]);console.log('RESULT: FAIL (fail-closed)');process.exit(2);} files=walk(d,[]); }
else for(const f of mode.split(',')){ const p=join(ROOT,f); if(existsSync(p))files.push(p); else missing.push(f); }
if(missing.length){ for(const m of missing)console.log('ERROR: target not found -> '+m); console.log('RESULT: FAIL — цель не найдена (fail-closed)'); process.exit(2); }
let hits=0,scanned=0,tooBig=0;
for(const p of files){ let st; try{st=statSync(p);}catch{continue;} if(!st.isFile())continue; if(st.size>2000000){tooBig++;continue;}
  let txt; try{txt=readFileSync(p,'utf8');}catch{continue;} scanned++;
  for(const{name,val}of needles) if(txt.includes(val)){console.log(`LEAK  ${name}  ->  ${relative(ROOT,p)}`);hits++;} }
if(scanned===0){ console.log('RESULT: FAIL — ничего не просканировано (fail-closed)'); process.exit(2); }
console.log(`\nSCAN ${mode}: scanned=${scanned}, skipped>2MB=${tooBig}, secrets=${needles.length}, leaks=${hits}`);
console.log(hits?'RESULT: FAIL — значения секретов найдены':'RESULT: PASS — значений секретов нет');
process.exit(hits?1:0);
