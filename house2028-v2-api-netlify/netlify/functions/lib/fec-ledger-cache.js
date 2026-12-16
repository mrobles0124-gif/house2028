const {createHash} = require('node:crypto');
function storeFor(name) { try { return require('@netlify/blobs').getStore({name, consistency:'eventual'}); } catch { return null; } }
async function bounded(fn, fallback) { let timer; try { return await Promise.race([Promise.resolve().then(fn), new Promise(resolve => {timer=setTimeout(()=>resolve(fallback),1200);})]); } catch { return fallback; } finally {clearTimeout(timer);} }
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function valid(d,id,cycle,category) {
 if (!d || d.committeeId!==id || d.cycle!==cycle || d.category!==category || d.reconciliationVersion!=='1.0.1' || d.status!=='transaction_controls_matched' || d.retrieval?.retrievalComplete!==true || d.financialControl?.financialControlMatch!==true || d.financialControl?.allReportControlsMatch!==true || d.coverage?.coverageAligned!==true || !Array.isArray(d.internalRecords) || d.internalRecords.length!==d.reconciliation?.includedRecords) return false;
 let sum=0; for(const r of d.internalRecords){if(typeof r.amount!=='number'||!Number.isFinite(r.amount))return false; sum+=Math.round(r.amount*100); if(!Number.isSafeInteger(sum))return false;}
 return sum===Math.round(d.financialControl.expectedAmount*100)&&sum===Math.round(d.financialControl.observedAmount*100);
}
async function reconciled(event, load) {
 const q=event.queryStringParameters||{}, id=String(q.committeeId||'').trim().toUpperCase(), year=new Date().getUTCFullYear(), current=year+year%2, cycle=Number(q.cycle||current), category=String(q.category||'political').trim().toLowerCase();
 const ttlMs=cycle<current?86400000:900000;
 const store=storeFor('fec-reconciled-v1'), key=`${id}/${cycle}/${category}`;
 const metrics={enabled:!!store,hit:false,written:false,ttlMs,ageMs:null};
 if(!/^C\d{8}$/.test(id)||!Number.isInteger(cycle)||cycle<1980||cycle>current||cycle%2||!['party','political'].includes(category)||!process.env.FEC_API_KEY) return {response:await load(event),metrics};
 if(store){const e=await bounded(()=>store.get(key,{type:'json'}),null); if(e&&Number.isFinite(e.savedAt)&&e.savedAt<=Date.now()&&Date.now()-e.savedAt<ttlMs&&valid(e.data,id,cycle,category)&&e.hash===digest(e.data)){metrics.hit=true;metrics.ageMs=Date.now()-e.savedAt;return {response:{statusCode:200,body:JSON.stringify(e.data)},metrics};}}
 const response=await load(event); if(store&&response.statusCode===200){const d=JSON.parse(response.body);if(valid(d,id,cycle,category)){metrics.written=await bounded(async()=>{await store.setJSON(key,{savedAt:Date.now(),data:d,hash:digest(d)});return true;},false);}}
 return {response,metrics};
}
function cooldown(cycle){const store=storeFor('fec-history-retry-v1');return {enabled:!!store,async read(ids){const blocked=new Set(); if(!store)return blocked;let i=0;const deadline=Date.now()+1200;await Promise.all(Array.from({length:Math.min(16,ids.length)},async()=>{while(i<ids.length&&Date.now()<deadline){const id=ids[i++];const e=await bounded(()=>store.get(`${cycle}/${id}`,{type:'json'}),null);if(e?.until>Date.now())blocked.add(id);}}));return blocked;},async write(ids){if(store)await Promise.all(ids.map(id=>bounded(()=>store.setJSON(`${cycle}/${id}`,{until:Date.now()+600000}),null)));}};}
module.exports={reconciled,cooldown,valid};
