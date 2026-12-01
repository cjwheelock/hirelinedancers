import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync('src/components/AdminInquiries.tsx', 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
function harness(props = {}) {
  let cursor = 0, dirty = true, tree;
  const slots = [], effects = [], calls = [], replies = [], matchingReplies = [], opened = [];
  const react = {
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = value; return [slots[i], next => { const v = typeof next === 'function' ? next(slots[i]) : next; if (!Object.is(v, slots[i])) { slots[i] = v; dirty = true; } }]; },
    useEffect(fn, deps) { const i = cursor++; if (!effects[i] || deps.some((v,j) => !Object.is(v,effects[i].deps[j]))) { effects[i]?.cleanup?.(); effects[i] = { deps, pending: fn }; } }
  };
  const client = { from(table) { const call = { table, methods: [] }; calls.push(call); const query = {}; for (const name of ['select','order','range','or','eq']) query[name] = (...args) => { call.methods.push([name,...args]); return query; }; query.abortSignal = () => Promise.resolve((table === 'matching_requests' ? matchingReplies : replies).shift() ?? { data: [], count: 0 }); return query; }, async rpc(name,args) { calls.push({name,args}); return replies.shift() ?? {data:null}; } };
  const compiledModule = {exports:{}};
  new Function('require','module','exports', compiled)((name) => name === 'react' ? react : name === 'react/jsx-runtime' ? {jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})} : name.includes('marketplace') ? {getMarketplaceClient:()=>client,readableError:e=>e.message} : name.includes('data/site') ? {eventTypes:[]} : {default:{}}, compiledModule,compiledModule.exports);
  function render() { cursor=0; dirty=false; tree=compiledModule.exports.AdminInquiries({...props,onOpenThread:id=>opened.push(id)}); for(const effect of effects) if(effect?.pending) {const fn=effect.pending; delete effect.pending; effect.cleanup=fn();} }
  return {get calls(){return calls.filter(c=>c.table!=='matching_requests');},get matchingCalls(){return calls.filter(c=>c.table==='matching_requests');},replies,matchingReplies,opened,filter:compiledModule.exports.inquirySearchFilter, async settle() { for(let n=0;n<15;n++){if(dirty)render(); await Promise.resolve();} }, nodes() { function walk(n){return !n || typeof n!=='object'?[]:Array.isArray(n)?n.flatMap(walk):[n,...walk(n.props?.children)];} return walk(tree); } };
}
const row = { id:'test-id',contact_name:'Test organizer',contact_email:'test@example.test',contact_phone_e164:'+15555550123',instructor_name:'Test instructor',status:'timed_out',created_at:'2020-01-01T00:00:00Z',message:'Old inquiry',booking_outcome:'unknown',completion_status:'unknown' };
const button=(h,label)=>h.nodes().find(n=>n.type==='button' && n.props.children===label);

test('all historical inquiry details are visible without a thread or status filter',async()=>{const h=harness();h.replies.push({data:[row],count:121});await h.settle();assert.equal(h.calls[0].table,'inquiries');assert.deepEqual(h.calls[0].methods,[['select','*',{count:'exact'}],['order','created_at',{ascending:false}],['order','id',{ascending:false}],['range',0,49]]);assert.ok(h.nodes().some(n=>n.type==='dd'&&n.props.children==='+15555550123'));button(h,'Next').props.onClick();await h.settle();assert.ok(h.calls[1].methods.some(m=>m[0]==='range'&&m[1]===50&&m[2]===99));});
test('search is applied server-side and resets pagination',async()=>{const h=harness();h.replies.push({data:[row],count:121});await h.settle();h.nodes().find(n=>n.type==='input').props.onChange({target:{value:'test@example.test'}});await h.settle();h.nodes().find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await h.settle();assert.ok(h.calls.at(-1).methods.some(m=>m[0]==='or'&&m[1].includes('contact_email.ilike."%test@example.test%"')));});
test('search quotes punctuation and escapes filter/LIKE characters',()=>{const h=harness();assert.ok(h.filter('a,b)%_"').includes('contact_name.ilike."%a,b)\\%\\_\\"%"'));});
test('failed query is an error, not an empty successful result',async()=>{const h=harness();h.replies.push({error:{message:'Denied'}});await h.settle();assert.ok(h.nodes().some(n=>n.props?.role==='alert'&&n.props.children==='Denied'));assert.equal(button(h,'Next'),undefined);});
test('unthreaded historical inquiries stay readable without navigating elsewhere',async()=>{const h=harness();h.replies.push({data:[row],count:1});await h.settle();await button(h,'View conversation').props.onClick();await h.settle();assert.equal(h.opened.length,0);assert.ok(h.nodes().some(n=>n.props?.role==='status'&&typeof n.props.children==='string'&&n.props.children.includes('no message thread')));});
test('thread drilldown resolves the selected inquiry before opening',async()=>{const h=harness();h.replies.push({data:[row],count:1});await h.settle();h.replies.push({data:'thread-id'});button(h,'View conversation').props.onClick();await h.settle();assert.deepEqual(h.opened,['thread-id']);assert.deepEqual(h.calls.at(-1),{name:'get_inquiry_primary_thread',args:{p_inquiry_id:'test-id'}});});

test('notification links display and expand the exact inquiry, with return to all',async()=>{const h=harness({focusInquiryId:row.id});h.replies.push({data:[row],count:1});await h.settle();assert.ok(h.calls[0].methods.some(m=>m[0]==='eq'&&m[1]==='id'&&m[2]===row.id));assert.equal(h.nodes().find(n=>n.type==='details').props.open,true);button(h,'View all inquiries').props.onClick();await h.settle();assert.ok(!h.calls.at(-1).methods.some(m=>m[0]==='eq'));});

test('legacy inquiry fields remain searchable and visible with nullable status',async()=>{const h=harness();h.replies.push({data:[{...row,contact_name:null,contact_email:null,name:'Legacy name',email:'legacy@example.test',location:'Legacy location',time_zone:'America/New_York',reply_by_date:'2020-01-02',status:null}],count:1});await h.settle();for(const value of ['Legacy name','legacy@example.test','Legacy location','America/New_York',new Intl.DateTimeFormat(undefined,{dateStyle:'medium'}).format(new Date('2020-01-02T12:00:00'))])assert.ok(h.nodes().some(n=>n.type==='dd'&&n.props.children===value));for(const field of ['name','email','location'])assert.ok(h.filter('legacy').includes(`${field}.ilike.`));});

const matching = {id:'synthetic-match',status:'new',contact_name:'Test matching organizer',contact_email:'matching@example.test',contact_phone:'+15555550124',event_type:'private-parties',event_city:'Baltimore',event_region:'MD',event_postal_code:'21209',message:'Example matching message',music_requests:"70's",budget_range:'$500',guest_count:25,venue_name:'Test venue',venue_has_speakers:false,venue_has_microphone:true,created_at:'2026-11-28T18:09:45Z',coverage_requests:{status:'outreach',routed_inquiry_id:null}};
test('unassigned matching requests and direct inquiries are both visible, with full submitted fields',async()=>{
  const h=harness();h.replies.push({data:[row],count:1});h.matchingReplies.push({data:[matching],count:1});await h.settle();
  assert.equal(h.nodes().filter(n=>n.type==='details').length,2);
  for(const v of Object.values(matching).filter(v=>typeof v==='number'||typeof v==='string').filter(v=>!['new','private-parties','Baltimore','MD','2026-11-28T18:09:45Z'].includes(v))) assert.ok(h.nodes().some(n=>n.type==='dd'&&n.props.children===v));
  assert.ok(h.nodes().some(n=>n.type==='span'&&n.props.children==='Finding an instructor'));
  assert.equal(h.nodes().filter(n=>n.type==='button'&&n.props.children==='View conversation').length,1);
  assert.ok(h.matchingCalls[0].methods[0][1].includes('coverage_requests(status,routed_inquiry_id)'));
});
test('one search filters both sources and matching pagination does not reload direct inquiries',async()=>{
  const h=harness();h.matchingReplies.push({data:[matching],count:25});await h.settle();
  const pager=h.nodes().find(n=>n.props?.['aria-label']==='Matching request pages');
  h.matchingReplies.push({data:[matching],count:25});
  pager.props.children.find(n=>n.type==='button' && n.props.children==='Next').props.onClick();await h.settle();
  assert.equal(h.calls.length,1);assert.ok(h.matchingCalls.at(-1).methods.some(m=>m[0]==='range'&&m[1]===10&&m[2]===19));
  h.nodes().find(n=>n.type==='input').props.onChange({target:{value:'Baltimore'}});await h.settle();
  h.nodes().find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await h.settle();
  for(const calls of [h.calls,h.matchingCalls]){assert.ok(calls.at(-1).methods.some(m=>m[0]==='or'&&m[1].includes('event_city.ilike."%Baltimore%"')));assert.ok(calls.at(-1).methods.some(m=>m[0]==='range'&&m[1]===0));}
});
test('assigned matching requests open the routed inquiry conversation, not the matching request ID',async()=>{
  const h=harness();h.matchingReplies.push({data:[{...matching,coverage_requests:{status:'covered',routed_inquiry_id:'routed-id'}}],count:1});await h.settle();
  assert.ok(h.nodes().some(n=>n.type==='span'&&n.props.children==='Instructor assigned'));
  h.replies.push({data:'routed-thread'});await button(h,'View conversation').props.onClick();await h.settle();
  assert.deepEqual(h.opened,['routed-thread']);assert.deepEqual(h.calls.at(-1).args,{p_inquiry_id:'routed-id'});
});
test('a matching load failure does not hide direct inquiries or show a false empty count',async()=>{
  const h=harness();h.replies.push({data:[row],count:1});h.matchingReplies.push({error:{message:'Matching load failed'}});await h.settle();
  assert.ok(h.nodes().some(n=>n.props?.role==='alert'&&n.props.children==='Matching load failed'));
  assert.ok(h.nodes().some(n=>n.type==='dd'&&n.props.children==='Old inquiry'));
});
