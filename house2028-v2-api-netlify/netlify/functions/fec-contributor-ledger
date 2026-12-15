const { reconcileInternal } = require('./fec-transaction-reconciliation.js');
const identity = require('./fec-contributor-identity.js');
const respond = (statusCode, data) => ({statusCode, headers: {'Content-Type':'application/json','Cache-Control':'no-store'}, body:JSON.stringify(data)});
const money = n => n / 100;
const pct = (n,d) => d ? Number((100*n/d).toFixed(2)) : null;
const validId = id => /^C\d{8}$/.test(id || '');
const MAX_IDENTITIES = 5;
exports.handler = async event => {
  const started = Date.now();
  if(event.httpMethod !== 'GET') return respond(405,{success:false,error:'Method not allowed.'});
  try {
    const response = await reconcileInternal(event);
    const data = JSON.parse(response.body);
    if(response.statusCode !== 200 || !data.success) return response;
    const {committeeId,cycle,category,financialControl,coverage, status} = data;
    if(status !== 'transaction_controls_matched' || financialControl?.financialControlMatch !== true || !Array.isArray(data.internalRecords)) {
      return respond(200,{success:true,committeeId,cycle,category,status:'ledger_blocked',reconciliationStatus:status,financialControl,coverage,complete:false,contributorRankingsReady:false});
    }
    const groups = new Map();
    let net = 0, gross = 0, missingNet = 0, missingGross = 0, missingCount = 0;
    for(const row of data.internalRecords){
      const amount = Math.round(row.amount*100);
      if(row.amount == null || !Number.isSafeInteger(amount)) throw Error('Invalid amount');
      net += amount; gross += Math.abs(amount);
      const id = String(row.contributorCommitteeId || '').trim().toUpperCase();
      if(!validId(id)){missingNet += amount; missingGross += Math.abs(amount); missingCount++; continue;}
      if(!groups.has(id)) groups.set(id,{committeeId:id,net:0,gross:0,count:0,names:new Set()});
      const g = groups.get(id); g.net += amount; g.gross += Math.abs(amount); g.count++;
      if(row.contributorName) g.names.add(row.contributorName);
    }
    if(!Number.isSafeInteger(net) || !Number.isSafeInteger(gross) || net !== Math.round(financialControl.observedAmount*100) || data.internalRecords.length !== data.reconciliation.includedRecords) throw Error('Ledger control mismatch');
    const ids = [...groups.keys()].sort();
    const resolved = new Map();
    // Bound upstream work: one batch per request, not a claim of full coverage.
    const selected = ids.slice(0,MAX_IDENTITIES);
    let lookupFailed = false;
    if(selected.length && Date.now()-started < 12000){
      try {
        const r = await identity.handler({...event,queryStringParameters:{cycle:String(cycle),committeeIds:selected.join(',')}});
        const d = JSON.parse(r.body);
        if(r.statusCode !== 200 || !d.success || !Array.isArray(d.identities)) throw Error('Identity lookup failed');
        for(const item of d.identities) if(selected.includes(item.committeeId) && Number(item.cycle) === cycle) resolved.set(item.committeeId,item);
      } catch {lookupFailed = true;}
    }
    let verifiedGross=0, verifiedNet=0, classifiedGross=0, verifiedCount=0;
    const classifications = new Map();
    const contributors = ids.map(id=>{
      const g=groups.get(id), i=resolved.get(id);
      const verified=i?.identityVerified===true;
      const classified=verified && i?.cycleClassificationVerified===true;
      if(verified){verifiedGross+=g.gross; verifiedNet+=g.net; verifiedCount++;}
      if(classified) classifiedGross+=g.gross;
      const key=classified ? (i.classificationForCycle?.committeeCategory || 'unknown') : 'unresolved';
      const c=classifications.get(key)||{net:0,gross:0}; c.net+=g.net;c.gross+=g.gross;classifications.set(key,c);
      return {committeeId:id,reportedNames:[...g.names].sort(),canonicalName:i?.canonicalName||null,identityVerified:verified,cycleClassificationVerified:classified,classificationForCycle:classified?i.classificationForCycle:null,identityStatus:i?.status||'not_resolved',recordCount:g.count,signedAmount:money(g.net),absoluteAmount:money(g.gross),attributionVerified:false};
    });
    const unresolved=classifications.get('unresolved')||{net:0,gross:0}; unresolved.net+=missingNet;unresolved.gross+=missingGross;classifications.set('unresolved',unresolved);
    return respond(200,{success:true,ledgerVersion:'1.0.0',committeeId,cycle,category,currency:'USD',status:'ledger_controls_matched',coverage,financialControl,ledger:{signedAmount:money(net),absoluteAmount:money(gross),recordCount:data.internalRecords.length,groupCount:ids.length,variance:0},identityCoverage:{basis:'absolute_transaction_amount',reportedIdentifierPercent:pct(gross-missingGross,gross),verifiedIdentityPercent:pct(verifiedGross,gross),verifiedCycleClassificationPercent:pct(classifiedGross,gross),verifiedSignedAmount:money(verifiedNet),unverifiedSignedAmount:money(net-verifiedNet),missingIdentifier:{recordCount:missingCount,signedAmount:money(missingNet),absoluteAmount:money(missingGross)},verifiedCommitteeCount:verifiedCount,identityBatchLimit:MAX_IDENTITIES,identityResponsesReceived:resolved.size,lookupFailed},contributors,classificationBreakdown:[...classifications].map(([category,g])=>({category,signedAmount:money(g.net),absoluteAmount:money(g.gross)})),dataQuality:{financialControlMatch:true,transactionAttributionVerified:false,transactionAmendmentReconciliationComplete:false,contributorRankingsReady:false,independentExpendituresIncluded:false},complete:false,source:'Federal Election Commission',sourceUrl:data.sourceUrl,durationMs:Date.now()-started,note:'Groups are reported committee identifiers, not verified original funding sources. Identity checks are bounded to the first five IDs in alphabetical order; remaining groups are unresolved. Financial control matching does not establish attribution. No definitive rankings.'});
  } catch(error){return respond(502,{success:false,error:'Unable to construct contributor ledger.',durationMs:Date.now()-started});}
};
