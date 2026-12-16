// Section-based facade: no all-or-nothing request or cross-category summation.
const routes={committees:'fec-committees',outside:'fec-independent-expenditures',political:'fec-contributor-analytics',party:'fec-contributor-analytics'};
exports.handler=async event=>{
 const q=event.queryStringParameters||{}, section=q.section;
 if(event.httpMethod!=='GET'||!Object.hasOwn(routes,section))return {statusCode:400,headers:{'Content-Type':'application/json'},body:JSON.stringify({success:false,error:'Invalid funding section or method'})};
 const params={cycle:q.cycle};
 if(section==='political'||section==='party'){params.committeeId=q.committeeId;params.category=section;}else params.candidateId=q.candidateId;
 return require('./'+routes[section]).handler({...event,queryStringParameters:params});
};
