const http=require('node:http')
function request(rows,model){
 if(!['qwen3:8b','qwen3.6:27b-q4_K_M'].includes(model))throw Error('model')
 const active=rows.filter(r=>['high','warn','unknown'].includes(r.level))
 if(active.some(r=>!['fw','disk','boot','av','sip','gate','ext','apps','browser'].includes(r.id)))throw Error('invalid');const facts=active.map(r=>[r.id,r.level])
 if(!facts.length)throw Error('empty')
 return {model,stream:false,think:false,options:{temperature:0,num_ctx:2048,num_predict:50},format:{type:'object',properties:{first:{type:'string',enum:facts.map(a=>a[0])}},required:['first'],additionalProperties:false},prompt:'Pick first priority. high before warn before unknown. Return JSON with first equal to id. '+JSON.stringify(facts)}
}
function verify(rows,text){
 const obj=JSON.parse(text),top=rows.find(x=>x.level==='high')||rows.find(x=>x.level==='warn')||rows.find(x=>x.level==='unknown')
 if(!top||Object.keys(obj).length!==1||!rows.some(x=>x.id===obj.first&&x.level===top.level))throw Error('mismatch')
 return obj.first
}
function suggest(rows,model,port){
 if(![11434,11528].includes(port))throw Error('port')
 const data=JSON.stringify(request(rows,model))
 return new Promise((resolve,reject)=>{
 const req=http.request({host:'127.0.0.1',port,path:'/api/generate',method:'POST',agent:false,headers:{'Content-Type':'application/json'}},res=>{
 let str='';res.on('data',d=>{str+=d;if(str.length>16384)req.destroy(Error('size'))})
 res.on('error',reject)
 res.on('end',()=>{try{if(res.statusCode!==200)throw Error('http');resolve(verify(rows,JSON.parse(str).response))}catch(e){reject(e)}})
 })
 req.on('error',reject);req.setTimeout(90000,()=>req.destroy(Error('timeout')));req.end(data)
 })
}
module.exports={request,verify,suggest}
