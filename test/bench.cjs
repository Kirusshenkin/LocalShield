const {suggest}=require('../ai.cjs')
const ids=['apps','fw','disk','av','boot','ext','browser']
async function run(){
 const model=process.argv[2]||'qwen3:8b',port=Number(process.argv[3]||11434)
 let accepted=0,failures=0,invalid=0
 const times=[]
 for(let i=0;i<18;i++){
  const levels=['warn','unknown','high','warn','ok','unknown','ok'].map(x=>i>=12&&x!=='ok'?'unknown':i>=6&&x==='high'?'ok':x)
  const rows=ids.map((id,j)=>({id,level:levels[(j+i)%7]}))
  const start=Date.now()
  try{await suggest(rows,model,port);accepted++}catch(e){if(e.message==='mismatch')invalid++;else failures++}
  times.push(Date.now()-start)
 }
 console.log({accepted,invalid,failures,medianMs:times.sort((a,b)=>a-b)[9],maxMs:times[17]})
}
run()
