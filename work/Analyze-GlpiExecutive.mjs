import fs from "node:fs/promises";
import path from "node:path";

const [, , datasetPath, inventoryPath, outputPath, settingsPath] = process.argv;
if (!datasetPath || !inventoryPath || !outputPath) throw new Error("Uso: node Analyze-GlpiExecutive.mjs <dados> <inventario> <saida> [configuracao]");
const dataset=JSON.parse(await fs.readFile(datasetPath,"utf8"));
const inventory=JSON.parse(await fs.readFile(inventoryPath,"utf8"));
const col=n=>Array.isArray(dataset.collections?.[n]?.items)?dataset.collections[n].items:[];
const cfg=n=>Array.isArray(inventory.collections?.[n]?.items)?inventory.collections[n].items:[];
const raw=n=>Array.isArray(inventory.raw_collections?.[n]?.items)?inventory.raw_collections[n].items:[];
const byId=a=>new Map(a.map(x=>[Number(x.id),x]));
const categoryMap=byId(cfg("ITILCategory")), rawCategoryMap=byId(raw("ITILCategory"));
const groupMap=byId(cfg("Group")), requestTypeMap=byId(cfg("RequestType")), slaMap=byId(cfg("SLA")), olaMap=byId(cfg("OLA"));
const asOf=new Date(dataset.generated_at);

function parseDate(v){if(!v)return null;const m=String(v).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);return m?new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}-03:00`):null;}
function dateKey(v){const d=v instanceof Date?v:parseDate(v);if(!d)return null;return new Intl.DateTimeFormat("en-CA",{timeZone:"America/Sao_Paulo",year:"numeric",month:"2-digit",day:"2-digit"}).format(d);}
function n(v){const x=Number(v);return Number.isFinite(x)?x:0;}
function quantile(values,q){const a=values.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return null;const p=(a.length-1)*q,b=Math.floor(p),r=p-b;return a[b+1]===undefined?a[b]:a[b]+r*(a[b+1]-a[b]);}
function stats(values){const a=values.filter(Number.isFinite);return{count:a.length,average:a.length?a.reduce((s,x)=>s+x,0)/a.length:null,median:quantile(a,.5),p90:quantile(a,.9)};}
function countBy(items,keyFn){const m=new Map();for(const x of items){const k=keyFn(x)||"Não informado";m.set(k,(m.get(k)||0)+1)}return[...m].map(([label,count])=>({label,count})).sort((a,b)=>b.count-a.count||String(a.label).localeCompare(String(b.label),"pt-BR"));}
function indexCount(items,ticketField){const m=new Map();for(const x of items){const id=n(x[ticketField]);m.set(id,(m.get(id)||0)+1)}return m;}
function indexList(items,ticketField,valueField,filter=()=>true){const m=new Map();for(const x of items.filter(filter)){const id=n(x[ticketField]),v=n(x[valueField]);if(!m.has(id))m.set(id,[]);if(v&&!m.get(id).includes(v))m.get(id).push(v)}return m;}

const ticketsRaw=col("Ticket").filter(x=>n(x.is_deleted)===0);
const ticketUsers=col("Ticket_User"), users=col("User"), groupTickets=col("Group_Ticket"), groupUsers=col("Group_User");
const followups=col("ITILFollowup").filter(x=>!x.itemtype||x.itemtype==="Ticket"), solutions=col("ITILSolution").filter(x=>!x.itemtype||x.itemtype==="Ticket");
const tasks=col("TicketTask"), satisfactions=col("TicketSatisfaction"), validations=col("TicketValidation"), costs=col("TicketCost"), itemTickets=col("Item_Ticket"), problems=col("Problem_Ticket"), changes=col("Change_Ticket");
const techByTicket=indexList(ticketUsers,"tickets_id","users_id",x=>n(x.type)===2);
const explicitGroupByTicket=indexList(groupTickets,"tickets_id","groups_id",x=>n(x.type)===2);
const groupsByUser=indexList(groupUsers,"users_id","groups_id",x=>groupMap.has(n(x.groups_id)));
const settings = settingsPath ? JSON.parse((await fs.readFile(settingsPath, "utf8")).replace(/^\uFEFF/, "")) : {};
const technicianNameOverrides = new Map(
  Object.entries(settings.technician_name_overrides ?? {}).map(([id, name]) => [Number(id), name]),
);
const userRows=users.map(u=>{const id=n(u.id),rawDisplay=[u.firstname,u.realname].filter(Boolean).join(" ").trim()||String(u.name||`Técnico #${u.id}`),display=technicianNameOverrides.get(id)||rawDisplay;return{id,display,is_active:n(u.is_active),is_deleted:n(u.is_deleted)}});
const usersByDisplay=new Map();for(const u of userRows){const key=u.display.normalize("NFD").replace(/\p{Diacritic}/gu,"").toLocaleLowerCase("pt-BR");if(!usersByDisplay.has(key))usersByDisplay.set(key,[]);usersByDisplay.get(key).push(u)}
const userMap=new Map();for(const group of usersByDisplay.values()){const ordered=[...group].sort((a,b)=>a.is_deleted-b.is_deleted||b.is_active-a.is_active||b.id-a.id),preferred=ordered[0];for(const u of group)userMap.set(u.id,`${u.display}${group.length>1&&u.id!==preferred.id?" (old)":""}`)}
const technicianCatalog=userRows.map(u=>({id:u.id,name:userMap.get(u.id),is_active:u.is_active,is_deleted:u.is_deleted})).sort((a,b)=>a.name.localeCompare(b.name,"pt-BR")||a.id-b.id);
const followupCount=indexCount(followups,"items_id"), solutionCount=indexCount(solutions,"items_id"), taskCount=indexCount(tasks,"tickets_id"), assetCount=indexCount(itemTickets,"tickets_id"), validationCount=indexCount(validations,"tickets_id"), costCount=indexCount(costs,"tickets_id"), problemCount=indexCount(problems,"tickets_id"), changeCount=indexCount(changes,"tickets_id");
const taskSeconds=new Map();for(const x of tasks){const id=n(x.tickets_id);taskSeconds.set(id,(taskSeconds.get(id)||0)+n(x.actiontime));}
const satisfactionByTicket=new Map();for(const x of satisfactions){const id=n(x.tickets_id),p=satisfactionByTicket.get(id);if(!p||n(x.id)>n(p.id))satisfactionByTicket.set(id,x);}

const statusLabels={1:"Novo",2:"Em atendimento",3:"Planejado",4:"Pendente",5:"Solucionado",6:"Fechado"};
const scaleLabels={1:"Muito baixa",2:"Baixa",3:"Média",4:"Alta",5:"Muito alta",6:"Crítica"};
const typeLabels={1:"Incidente",2:"Requisição"};
function categoryName(id){return categoryMap.get(id)?.completename||categoryMap.get(id)?.name||`Categoria ${id}`;}
function groupName(id){return groupMap.get(id)?.completename||groupMap.get(id)?.name||`Grupo ${id}`;}
function heuristicGroup(category,title){const s=`${category} ${title}`.normalize("NFD").replace(/\p{Diacritic}/gu,"").toLowerCase();if(s.includes("sesmt"))return 13;if(/sistemas|korp|senior|kaizen|desenvolv/.test(s))return 3;if(/infraestrutura|equipamento|hardware|rede|impress|email|e-mail|telefon|acesso|pasta/.test(s))return 2;return 0;}
function inferGroup(ticket){
  const id=n(ticket.id), explicit=explicitGroupByTicket.get(id)||[], categoryId=n(ticket.itilcategories_id), categoryGroup=n(rawCategoryMap.get(categoryId)?.groups_id);
  const techGroups=[...new Set((techByTicket.get(id)||[]).flatMap(u=>groupsByUser.get(u)||[]))];
  let groupId=explicit[0]||categoryGroup||techGroups[0]||heuristicGroup(categoryId?categoryName(categoryId):"",ticket.name||"");
  let source=explicit.length?"Vínculo explícito":categoryGroup?"Categoria":techGroups.length?"Grupo do técnico":groupId?"Categoria/título":"Não identificado";
  const candidates=[...new Set([...explicit,...(categoryGroup?[categoryGroup]:[]),...techGroups].filter(Boolean))];
  return{group_id:groupId,group:groupId?groupName(groupId):"Sem grupo inferido",group_source:source,group_conflict:candidates.length>1,group_candidates:candidates.map(groupName).join(", ")};
}

const tickets=ticketsRaw.map(t=>{
  const id=n(t.id), created=parseDate(t.date), solved=parseDate(t.solvedate), closed=parseDate(t.closedate), taken=parseDate(t.takeintoaccountdate), slaDeadline=parseDate(t.time_to_resolve), olaDeadline=parseDate(t.internal_time_to_resolve), sat=satisfactionByTicket.get(id), grp=inferGroup(t), techIds=[...new Set(techByTicket.get(id)||[])];
  const solutionHours=t.solve_delay_stat==null?null:n(t.solve_delay_stat)/3600, waitingHours=t.waiting_duration==null?null:n(t.waiting_duration)/3600;
  return{id,title:String(t.name||""),created_at:t.date||null,created_date:dateKey(created),taken_at:t.takeintoaccountdate||null,solved_at:t.solvedate||null,solved_date:dateKey(solved),closed_at:t.closedate||null,closed_date:dateKey(closed),status_id:n(t.status),status:statusLabels[n(t.status)]||`Status ${t.status}`,type_id:n(t.type),type:typeLabels[n(t.type)]||`Tipo ${t.type}`,
    category_id:n(t.itilcategories_id),category:n(t.itilcategories_id)?categoryName(n(t.itilcategories_id)):"Sem categoria",urgency:scaleLabels[n(t.urgency)]||"Não informada",impact:scaleLabels[n(t.impact)]||"Não informado",priority:scaleLabels[n(t.priority)]||"Não informada",priority_id:n(t.priority),request_type:requestTypeMap.get(n(t.requesttypes_id))?.name||`Tipo ${n(t.requesttypes_id)}`,
    ...grp,assigned_technician:techIds.length>0,technician_count:techIds.length,technician_ids:techIds,technicians:techIds.map(techId=>userMap.get(techId)||`Técnico #${techId}`),primary_technician_id:techIds[0]||null,primary_technician:techIds.length?(userMap.get(techIds[0])||`Técnico #${techIds[0]}`):"Sem técnico",sla_name:slaMap.get(n(t.slas_id_ttr))?.name||"Sem SLA",ola_name:olaMap.get(n(t.olas_id_ttr))?.name||"Sem OLA",sla_deadline:t.time_to_resolve||null,ola_deadline:t.internal_time_to_resolve||null,sla_compliant:slaDeadline&&solved?solved<=slaDeadline:null,ola_compliant:olaDeadline&&solved?solved<=olaDeadline:null,sla_breach_hours:slaDeadline&&solved?Math.max(0,(solved-slaDeadline)/36e5):null,ola_breach_hours:olaDeadline&&solved?Math.max(0,(solved-olaDeadline)/36e5):null,
    take_into_account_hours:t.takeintoaccount_delay_stat==null?null:n(t.takeintoaccount_delay_stat)/3600,solution_hours:solutionHours,waiting_hours:waitingHours,waiting_share:solutionHours>0?Math.min(1,waitingHours/solutionHours):null,action_hours:t.actiontime==null?null:n(t.actiontime)/3600,followups:followupCount.get(id)||0,solutions:solutionCount.get(id)||0,tasks:taskCount.get(id)||0,task_hours:(taskSeconds.get(id)||0)/3600,assets:assetCount.get(id)||0,linked_asset:(assetCount.get(id)||0)>0,
    satisfaction:sat?.satisfaction?n(sat.satisfaction):null,satisfaction_answered:Boolean(sat?.date_answered),satisfaction_date:dateKey(parseDate(sat?.date_answered)),approvals:validationCount.get(id)||0,cost_records:costCount.get(id)||0,problem_links:problemCount.get(id)||0,change_links:changeCount.get(id)||0};
});

const dates=tickets.map(x=>x.created_date).filter(Boolean).sort();
const minDate=dates[0],maxDate=dateKey(asOf),defaultEnd=maxDate,defaultStart=dateKey(new Date(asOf.getTime()-30*864e5));
function inRange(date,start,end){return Boolean(date&&date>=start&&date<=end);}
function summarize(start,end){
  const cohort=tickets.filter(t=>inRange(t.created_date,start,end));
  const solvedEvents=tickets.filter(t=>inRange(t.solved_date,start,end)),closedEvents=tickets.filter(t=>inRange(t.closed_date,start,end));
  const endTime=new Date(`${end}T23:59:59-03:00`),startTime=new Date(`${start}T00:00:00-03:00`);
  const backlog=tickets.filter(t=>{const o=parseDate(t.created_at),s=parseDate(t.solved_at);return o&&o<=endTime&&(!s||s>endTime)});
  const priorBacklog=tickets.filter(t=>{const o=parseDate(t.created_at),s=parseDate(t.solved_at);return o&&o<startTime&&(!s||s>=startTime)});
  const sla=cohort.filter(t=>t.sla_compliant!==null),ola=cohort.filter(t=>t.ola_compliant!==null),answered=cohort.filter(t=>t.satisfaction_answered&&Number.isFinite(t.satisfaction));
  const overdue=backlog.filter(t=>{const d=parseDate(t.sla_deadline);return d&&d<endTime});
  const breach=sla.filter(t=>!t.sla_compliant),olaBreach=ola.filter(t=>!t.ola_compliant);
  const firstContact=cohort.filter(t=>t.solved_at&&t.solutions===1&&t.followups<=1);
  const groupRows=countBy(cohort,t=>t.group).map(g=>{const own=cohort.filter(t=>t.group===g.label),eligible=own.filter(t=>t.sla_compliant!==null),sol=own.filter(t=>t.solved_at);return{group:g.label,created:g.count,solved:sol.length,open:own.filter(t=>[1,2,3,4].includes(t.status_id)).length,sla_rate:eligible.length?eligible.filter(t=>t.sla_compliant).length/eligible.length:null,median_solution:stats(sol.map(t=>t.solution_hours)).median,source_coverage:own.length?own.filter(t=>t.group!=="Sem grupo inferido").length/own.length:null};});
  const dayCount=Math.round((Date.parse(`${end}T00:00:00Z`)-Date.parse(`${start}T00:00:00Z`))/864e5)+1;
  return{start,end,days:dayCount,volume:{created:cohort.length,solved:solvedEvents.length,closed:closedEvents.length,net_flow:cohort.length-solvedEvents.length,backlog_end:backlog.length,backlog_start:priorBacklog.length,backlog_change:backlog.length-priorBacklog.length,solved_waiting:backlog.filter(t=>t.status_id===5).length},service:{sla_eligible:sla.length,sla_compliant:sla.filter(t=>t.sla_compliant).length,sla_rate:sla.length?sla.filter(t=>t.sla_compliant).length/sla.length:null,sla_breaches:breach.length,sla_breach_hours:stats(breach.map(t=>t.sla_breach_hours)),ola_eligible:ola.length,ola_compliant:ola.filter(t=>t.ola_compliant).length,ola_rate:ola.length?ola.filter(t=>t.ola_compliant).length/ola.length:null,ola_breaches:olaBreach.length,ola_breach_hours:stats(olaBreach.map(t=>t.ola_breach_hours)),overdue_backlog:overdue.length,first_response:stats(cohort.map(t=>t.take_into_account_hours)),solution:stats(cohort.filter(t=>t.solved_at).map(t=>t.solution_hours)),waiting:stats(cohort.map(t=>t.waiting_hours)),waiting_share:stats(cohort.map(t=>t.waiting_share))},quality:{categorized:cohort.filter(t=>t.category_id>0).length,categorized_rate:cohort.length?cohort.filter(t=>t.category_id>0).length/cohort.length:null,technician:cohort.filter(t=>t.assigned_technician).length,technician_rate:cohort.length?cohort.filter(t=>t.assigned_technician).length/cohort.length:null,group_inferred:cohort.filter(t=>t.group!=="Sem grupo inferido").length,group_rate:cohort.length?cohort.filter(t=>t.group!=="Sem grupo inferido").length/cohort.length:null,group_conflicts:cohort.filter(t=>t.group_conflict).length,with_followup:cohort.filter(t=>t.followups>0).length,with_solution:cohort.filter(t=>t.solutions>0).length,multiple_solutions:cohort.filter(t=>t.solutions>1).length,first_contact_proxy:firstContact.length,first_contact_rate:cohort.length?firstContact.length/cohort.length:null,with_task:cohort.filter(t=>t.tasks>0).length,with_asset:cohort.filter(t=>t.linked_asset).length,asset_rate:cohort.length?cohort.filter(t=>t.linked_asset).length/cohort.length:null,problem_links:cohort.reduce((s,t)=>s+t.problem_links,0),change_links:cohort.reduce((s,t)=>s+t.change_links,0),cost_records:cohort.reduce((s,t)=>s+t.cost_records,0)},experience:{surveys:cohort.filter(t=>t.satisfaction!==null||t.satisfaction_answered).length,answered:answered.length,response_rate:cohort.filter(t=>t.satisfaction!==null||t.satisfaction_answered).length?answered.length/cohort.filter(t=>t.satisfaction!==null||t.satisfaction_answered).length:null,average:answered.length?answered.reduce((s,t)=>s+t.satisfaction,0)/answered.length:null,distribution:countBy(answered,t=>String(t.satisfaction))},distributions:{status:countBy(cohort,t=>t.status),type:countBy(cohort,t=>t.type),category:countBy(cohort,t=>t.category),group:countBy(cohort,t=>t.group),group_source:countBy(cohort,t=>t.group_source),priority:countBy(cohort,t=>t.priority),urgency:countBy(cohort,t=>t.urgency),impact:countBy(cohort,t=>t.impact),request_type:countBy(cohort,t=>t.request_type)},groups:groupRows};
}

const defaultPeriod=summarize(defaultStart,defaultEnd),allTime=summarize(minDate,maxDate);
const endpoints=Object.entries(dataset.collections||{}).map(([itemtype,v])=>({itemtype,label:v.label,supported:Boolean(v.supported),count:n(v.count),error:v.error||""}));
const output={generated_at:new Date().toISOString(),collected_at:dataset.generated_at??null,source:dataset.source,bounds:{min_date:minDate,max_date:maxDate,default_start:defaultStart,default_end:defaultEnd},default_period:defaultPeriod,all_time:allTime,tickets,technician_catalog:technicianCatalog,endpoints,method:{period:"Demanda por data de abertura; solucionados e fechados por data do evento; backlog reconstruído na data final.",group_inference:"Vínculo explícito > categoria > grupo do técnico > categoria/título.",privacy:dataset.scope}};
await fs.mkdir(path.dirname(outputPath),{recursive:true});await fs.writeFile(outputPath,JSON.stringify(output,null,2),"utf8");
console.log(JSON.stringify({generated_at:dataset.generated_at,bounds:output.bounds,default_period:defaultPeriod,group_sources:defaultPeriod.distributions.group_source,group_conflicts:defaultPeriod.quality.group_conflicts},null,2));
