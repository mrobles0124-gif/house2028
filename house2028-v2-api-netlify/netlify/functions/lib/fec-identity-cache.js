const DAY = 86400000;
function initializeBlobs(event) {
  try {
    require('@netlify/blobs').connectLambda(event);
    return true;
  } catch (error) {
    console.error('[FEC Cache] Context initialization failed:', {
      name: error.name
    });
    return false;
  }
}
function createCache(kind, cycle) {
let store;

try {
  const { getStore } = require('@netlify/blobs');

  store = getStore({
    name: 'fec-identity-v1',
    consistency: 'eventual'
  });

  console.log('[FEC Cache] Storage initialized successfully');
} catch (error) {
  console.error('[FEC Cache] Initialization failed:', {
    name: error.name,
    message: error.message
  });
}
  const enabled = Boolean(store);
  const metrics = {enabled, hits:0, misses:0, writes:0, errors:0, bypassed:0};
  const year = new Date().getUTCFullYear();
  const ttl = DAY * (kind === 'historical' && cycle < year + year%2 ? 30 : 7);
  const key = id => `${kind}/${cycle}/${id}`;
  const valid = (id, item) => item?.committeeId === id && item.identityVerified === true && typeof item.canonicalName === 'string' && !!item.canonicalName.trim() && item.attributionVerified === false && (kind === 'bulk' ? item.cycleClassificationVerified === false && item.identitySource === 'fec_bulk_committee_record' : item.cycle === cycle && item.cycleClassificationVerified === true && item.retrieval?.current?.complete === true && item.retrieval?.historical?.complete === true);
  // Bound total cache latency per phase; no stale or negative cache entries.
  async function run(items, fn) {
    const deadline = Date.now()+1500;
    let cursor=0;
    await Promise.all(Array.from({length:Math.min(16,items.length)},async()=>{
      while(cursor<items.length && Date.now()<deadline){
        const item=items[cursor++];
        let timer;
        try { await Promise.race([fn(item),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('cache timeout')),Math.max(1,deadline-Date.now()));})]); }
        catch (error) {
  metrics.errors++;
  console.error('[FEC Cache] Operation failed:', {
    kind,
    name: error.name,
    message: error.message
  });
} finally { clearTimeout(timer); }
      }
    }));
    metrics.bypassed += items.length-cursor;
  }
  return {enabled, stats:()=>({...metrics}), async readMany(ids){
    const hits=new Map();
    if(store) await run(ids,async id=>{
      const entry=await store.get(key(id),{type:'json'});
      if(entry?.version===1 && entry.cycle===cycle && entry.kind===kind && Number.isFinite(entry.savedAt) && entry.savedAt<=Date.now() && Date.now()-entry.savedAt<ttl && valid(id,entry.item)) hits.set(id,entry.item);
    });
    metrics.hits=hits.size; metrics.misses=ids.length-hits.size;
    return new Map(hits);
  }, async writeMany(entries){
    if(store) await run(entries.filter(([id,item])=>valid(id,item)),async ([id,item])=>{
      await store.setJSON(key(id),{version:1,kind,cycle,savedAt:Date.now(),item}); metrics.writes++;
    });
  }};
}
module.exports = { createCache, initializeBlobs };
