'use strict';
const VERSION='1.0.0';
const reply=(statusCode,data)=>({statusCode,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'},body:JSON.stringify(data)});
const handlers={committees:()=>require('./fec-committees').handler,finances:()=>require('./fec-committee-totals').handler,contributors:()=>require('./fec-contributor-analytics').handler,outside:()=>require('./fec-independent-expenditures').handler,reconciliation:()=>require('./fec-expenditure-reconciliation').handler};
function createHandler(load=handlers){return async event=>{
 const started=Date.now(),q=event.queryStringParameters||{},candidateId=String(q.candidateId||'').trim().toUpperCase(),cycle=Number(q.cycle),section=String(q.section||'overview'),category=String(q.category||'political'),requested=String(q.committeeId||'').trim().toUpperCase();
 const y=new Date().getUTCFullYear(),current=y+y%2;
 if(event.httpMethod!=='GET')return reply(405,{success:false,error:'Method not allowed'});
 if(!/^[HSP]\d[A-Z]{2}\d{5}$/.test(candidateId)||!/^\d{4}$/.test(String(q.cycle))||cycle%2||cycle<1980||cycle>current)return reply(400,{success:false,error:'Invalid candidate ID or cycle'});
 if(!['overview','contributors','outside','reconciliation'].includes(section)||!['all','political','party','transfers','other'].includes(category)||(requested&&!/^C\d{8}$/.test(requested)))return reply(400,{success:false,error:'Invalid section, category or committee ID'});
 const sections={},base={fundingVersion:VERSION,candidateId,cycle,currency:'USD',section,sourceUrl:`https://www.fec.gov/data/candidate/${candidateId}/?cycle=${cycle}`,congressionalIdentityVerified:false,originalFundingAttributionVerified:false,complete:false};
 async function call(name,params,scope){try{const r=await load[name]()({...event,queryStringParameters:{cycle:String(cycle),...params}});const d=JSON.parse(r.body);if(r.statusCode!==200||d.success!==true)return {status:'unavailable',upstreamStatus:r.statusCode};if(d.cycle!==cycle||Object.entries(scope).some(([k,v])=>d[k]!==v))return {status:'unavailable',reason:'scope_mismatch'};return {status:d.found===false||['no_reported_data','no_reported_aggregate_data','no_data'].includes(d.status)?'no_data':d.status==='analytics_blocked'||(name==='reconciliation'&&d.dataQuality?.productionReconciliationMatch!==true)||(name==='outside'&&d.dataQuality?.aggregateControlsMatch!==true)?'limited':'available',data:d};}catch{return {status:'unavailable',reason:'upstream_failure'};}}
 let selectedCommitteeId=null;
 if(section==='outside'||section==='reconciliation')sections[section]=await call(section,{candidateId},{candidateId});
 else {
 sections.committees=await call('committees',{candidateId},{candidateId});
 const d=sections.committees.data;
 if(d?.found===true&&d.verifiedWithFec===true&&d.complete===true&&Array.isArray(d.principalCommittees)&&Array.isArray(d.authorizedCommittees)){
 const eligible=d.authorizedCommittees.filter(x=>x.isAuthorized===true&&/^C\d{8}$/.test(x.committeeId));
 if(requested){if(eligible.some(x=>x.committeeId===requested))selectedCommitteeId=requested;}
 else if(d.principalCommittees.length===1&&eligible.some(x=>x.committeeId===d.principalCommittees[0].committeeId))selectedCommitteeId=d.principalCommittees[0].committeeId;
 }
 const name=section==='overview'?'finances':'contributors';
 sections[name]=selectedCommitteeId?await call(name,{committeeId:selectedCommitteeId,...(name==='contributors'?{category}:{})},{committeeId:selectedCommitteeId,...(name==='contributors'?{category}:{})}):{status:'not_selected',reason:'verified_authorized_committee_required'};
 }
 const values=Object.values(sections),usable=values.some(x=>['available','no_data','limited'].includes(x.status));
 return reply(usable?200:502,{success:usable,...base,selectedCommitteeId,sections,status:values.every(x=>['available','no_data'].includes(x.status))?'available':usable?'partial':'unavailable',durationMs:Date.now()-started,note:'Sections are retrieved separately to bound work. Committee totals are not candidate-wide totals. Outside spending is not campaign receipts. Source coverage and reconciliation flags remain authoritative; available does not mean fully verified.'});
};}
exports.createHandler=createHandler;
exports.handler=createHandler();
