'use strict'
// Apply the unchanged historical online-index migration outside a multi-
// statement transaction, then resolve only after checking its actual effects.
// All other migrations use Prisma deploy normally.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {spawnSync}=require('node:child_process')
const {Client}=require('pg')
const migration='20261014080000_submission_read_indexes'
const schemaFile=path.resolve(process.argv[2]||path.join(__dirname,'schema.prisma'))
const migrations=path.join(path.dirname(schemaFile),'migrations')
const prisma=path.resolve(__dirname,'../node_modules/.bin/prisma')
const run=(args,file=schemaFile)=>{
 const result=spawnSync(prisma,[...args,'--schema',file],{stdio:'inherit',env:process.env})
 if(result.error||result.status!==0)throw Error('Prisma migration command failed')
}
const expected=[
 {name:'otog_submission_status_problem_user_idx',keys:['status','"problemId"','"userId"'],options:'0 0 0'},
 {name:'otog_submission_user_problem_latest_idx',keys:['"userId"','"problemId"','"creationDate" DESC'],options:'0 0 3'}
]
async function main(){
 const url=new URL(process.env.DATABASE_URL)
 const schema=url.searchParams.get('schema')||'public'
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema))throw Error('Unsupported schema identifier')
 url.searchParams.delete('schema')
 const client=new Client({connectionString:url.toString()})
 await client.connect()
 let temp
 try{
  await client.query('SELECT pg_advisory_lock(140151,hashtext($1))',[schema])
  await client.query('SET search_path TO "'+schema+'"')
  const history=async()=>{
   const exists=(await client.query("SELECT to_regclass('_prisma_migrations') AS name")).rows[0].name
   return exists?(await client.query('SELECT migration_name,finished_at,rolled_back_at FROM "_prisma_migrations"')).rows:[]
  }
  const applied=rows=>rows.some(row=>row.migration_name===migration&&row.finished_at&&!row.rolled_back_at)
  let rows=await history()
  if(rows.some(row=>!row.finished_at&&!row.rolled_back_at))throw Error('Resolve existing failed migrations after inspecting database state before deploying.')
  if(!applied(rows)&&fs.existsSync(path.join(migrations,migration))){
   // Deploy only the prefix if it has not already been applied. Preserve
   // original file bytes in the temporary migration directory.
   const names=fs.readdirSync(migrations,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name).sort()
   const prefix=names.filter(name=>name<migration)
   const finished=new Set(rows.filter(row=>row.finished_at&&!row.rolled_back_at).map(row=>row.migration_name))
   if(prefix.some(name=>!finished.has(name))){
    temp=fs.mkdtempSync(path.join(os.tmpdir(),'otog-migration-prefix-'))
    fs.copyFileSync(schemaFile,path.join(temp,'schema.prisma'))
    const out=path.join(temp,'migrations');fs.mkdirSync(out)
    fs.copyFileSync(path.join(migrations,'migration_lock.toml'),path.join(out,'migration_lock.toml'))
    for(const name of prefix)fs.cpSync(path.join(migrations,name),path.join(out,name),{recursive:true})
    run(['migrate','deploy'],path.join(temp,'schema.prisma'))
   }
   // The historical file is deliberately retained byte-for-byte. Restrict
   // this exceptional execution path to its two known CREATE statements.
   const statements=fs.readFileSync(path.join(migrations,migration,'migration.sql'),'utf8')
    .replace(/^\s*--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean)
   if(statements.length!==2||statements.some((s,i)=>!s.startsWith('CREATE INDEX CONCURRENTLY IF NOT EXISTS "'+expected[i].name+'"')))
    throw Error('Unexpected historical online-index migration contents')
   for(const statement of statements)await client.query(statement)
   const actual=(await client.query(`SELECT I.relname, X.indisvalid, X.indisready, X.indisunique,
     X.indnkeyatts, X.indnatts, X.indoption::text AS options, A.amname,
     X.indpred IS NULL AS unfiltered, X.indexprs IS NULL AS simple,
     ARRAY(SELECT pg_get_indexdef(X.indexrelid,n,true) FROM generate_series(1,X.indnkeyatts::int) n) AS keys
     FROM pg_index X JOIN pg_class I ON I.oid=X.indexrelid JOIN pg_am A ON A.oid=I.relam
     WHERE X.indrelid=to_regclass('submission') AND I.relname=ANY($1::text[])`,[expected.map(e=>e.name)])).rows
   for(const e of expected){
    const x=actual.find(row=>row.relname===e.name)
    if(!x||!x.indisvalid||!x.indisready||x.indisunique||!x.unfiltered||!x.simple||x.amname!=='btree'||
       x.indnkeyatts!==e.keys.length||x.indnatts!==e.keys.length||x.options!==e.options||
       JSON.stringify(x.keys.map(k=>k.replace(/ DESC$/,'')))!==JSON.stringify(e.keys.map(k=>k.replace(/ DESC$/,''))))
      throw Error('Historical index is missing, invalid, or differs from its expected definition: '+e.name)
   }
   run(['migrate','resolve','--applied',migration])
  }
  run(['migrate','deploy'])
 }finally{
  if(temp)fs.rmSync(temp,{recursive:true,force:true})
  await client.end()
 }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
