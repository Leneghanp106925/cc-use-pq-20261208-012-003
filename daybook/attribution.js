import {adjacent} from '../receipts/contract.js';
import {rate} from './visitors.js';
import {tradeLedger} from './trade.js';

const order = ['delivered','opened','claimed','redeemed'];
const hour = 3600000;

function groupContacts(rows,campaign) {
  const groups = new Map();
  for (const row of rows) {
    if (row.source!=='marketing' || row.campaign!==campaign.id) continue;
    const list = groups.get(row.contact) ?? [];
    list.push(row);
    groups.set(row.contact,list);
  }
  return groups;
}

function ledgersOf(rows) {
  const groups = new Map();
  for (const row of rows) {
    const list = groups.get(row.store) ?? [];
    list.push(row);
    groups.set(row.store,list);
  }
  return new Map([...groups].map(([store,list]) => [store,tradeLedger(list)]));
}

function reached(phase) {
  return phase>1 ? {opened:1,claimed:phase>2 ? 1 : 0} : {opened:0,claimed:0};
}

function resolve(row,cursor,context) {
  const {campaign,claimStore,stores,ledgers,sealed} = context;
  const target = row.purchaseStore ?? claimStore;
  const sale = ledgers.get(target)?.sales.get(row.sale);
  if (!sale || sale.at<cursor.at || sale.at>row.at) return {issue:'NO_SALE_FOR_REDEMPTION'};
  if (target===claimStore) return {cross:false,store:target,sale};
  if (!campaign.crossStore) return {issue:'CROSS_STORE_NOT_ALLOWED'};
  if (stores.get(target)?.region!==stores.get(claimStore)?.region) {
    return {issue:'CROSS_STORE_OUTSIDE_REGION'};
  }
  const unconfirmed = !sealed(claimStore,'marketing',context.delivered.day) ||
    !sealed(target,'pos',sale.day);
  return {cross:true,store:target,sale,unconfirmed};
}

function funnel(list,start,limit,context,claims) {
  let cursor = start;
  let phase = 1;
  let amount = 0;
  const issues = [];
  for (const row of list) {
    if (row.at>limit) break;
    if (row===start || row.at<cursor.at || row.type!==order[phase]) continue;
    if (row.type==='redeemed') {
      const found = resolve(row,cursor,context);
      if (found.issue) {
        issues.push({code:found.issue,event:row.id,day:row.day,store:context.claimStore});
        continue;
      }
      if (claims.has(found.store+'/'+found.sale.id)) {
        issues.push({code:'SALES_ALREADY_CLAIMED',event:row.id,day:row.day,store:context.claimStore,
          sale:found.sale.id,purchaseStore:found.store});
        continue;
      }
      claims.add(found.store+'/'+found.sale.id);
      phase++;
      return {phase,amount:found.sale.amount,issues,...found,event:row.id};
    }
    cursor = row;
    phase++;
  }
  return {phase,amount,issues};
}

export function latestEligibleDay(campaign,day) {
  return adjacent(day,Math.ceil(campaign.redeemHours/24));
}

export function campaignLedger(definition, rows, ledger, options={}) {
  const stores = definition.stores;
  const ledgers = options.ledgers ?? ledgersOf(rows);
  const sealed = options.sealed ?? (() => true);
  const views = new Map();
  const candidates = [];
  for (const campaign of definition.campaigns.values()) {
    for (const list of groupContacts(rows,campaign).values()) {
      list.sort((a,b) => a.at-b.at || a.id.localeCompare(b.id));
      const delivered = list.find(row => row.type==='delivered');
      if (!delivered) continue;
      candidates.push({campaign,list,delivered});
    }
  }
  candidates.sort((a,b) => a.delivered.at-b.delivered.at ||
    a.campaign.id.localeCompare(b.campaign.id) || a.delivered.id.localeCompare(b.delivered.id));
  const claims = new Set();
  const found = [];
  for (const {campaign,list,delivered} of candidates) {
    const context = {campaign,claimStore:delivered.store,delivered,stores,ledgers,sealed};
    const outcome = funnel(list,delivered,delivered.at+campaign.redeemHours*hour,context,claims);
    found.push({campaign,delivered,outcome});
  }
  for (const {campaign,delivered,outcome} of found) {
    const key = [delivered.store,delivered.day,campaign.id].join('/');
    const state = views.get(key) ?? {delivered:0,opened:0,claimed:0,redeemed:0,sales:0,issues:[],links:[]};
    state.delivered++;
    const counted = reached(outcome.phase);
    state.opened+=counted.opened;
    state.claimed+=counted.claimed;
    if (outcome.store && !outcome.issue) {
      state.redeemed++;
      state.sales+=outcome.amount;
      state.links.push({store:outcome.store,day:outcome.sale.day,sale:outcome.sale.id,
        cross:outcome.cross,confirmed:!outcome.unconfirmed,event:outcome.event});
    }
    state.issues.push(...outcome.issues);
    views.set(key,state);
  }
  return views;
}

export function campaignDay(definition,views,storeId,day) {
  const output = [];
  for (const campaign of definition.campaigns.values()) {
    if (day<campaign.first || day>campaign.last) continue;
    const key = [storeId,day,campaign.id].join('/');
    const found = views.get(key) ?? {delivered:0,opened:0,claimed:0,redeemed:0,sales:0,issues:[],links:[]};
    const issues = [...found.issues,...found.links.filter(link => !link.confirmed).map(link => ({
      code:'CROSS_STORE_UNCONFIRMED',event:link.event,day:link.day,store:storeId,
      sale:link.sale,purchaseStore:link.store,
    }))];
    output.push({campaign:campaign.id,through:latestEligibleDay(campaign,day),
      delivered:found.delivered,opened:found.opened,claimed:found.claimed,redeemed:found.redeemed,
      sales:found.sales,issues,links:found.links,
      openRate:rate(found.opened,found.delivered),claimRate:rate(found.claimed,found.opened),
      redemptionRate:rate(found.redeemed,found.claimed)});
  }
  return output;
}
