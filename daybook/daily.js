import {adjacent,date,requireThat} from '../receipts/contract.js';
import {active,coverage} from '../receipts/registry.js';
import {campaignDay,campaignLedger} from './attribution.js';
import {tradeLedger,tradingDay} from './trade.js';
import {rate,visitsOf} from './visitors.js';

function closed(cells) {
  return cells.every(item => item.closed);
}

function dateSpan(first,last) {
  const range = [];
  for (let day=first;day<=last;day=adjacent(day,1)) range.push(day);
  return range;
}

function contributingRows(registry,store) {
  return active(registry,store).map(item => item.event);
}

function sealedSource(registry) {
  return (store,source,day) => registry.partitions[[store,source,day].join('/')]?.closed ?? false;
}

function marketRows(registry) {
  return active(registry).map(item => item.event);
}

function alerts(traffic,trade,comparison) {
  const notices = [];
  if (traffic && traffic.passers && traffic.entryRate!==null && traffic.entryRate<2500) {
    notices.push({code:'LOW_ENTRY_RATE',value:traffic.entryRate,threshold:2500,
      explanation:'经过入口的客流较多，入店率低于四分之一'});
  }
  if (trade && trade.gross && rate(trade.refunds,trade.gross)>2000) {
    notices.push({code:'HIGH_REFUND_SHARE',value:rate(trade.refunds,trade.gross),threshold:2000,
      explanation:'本营业日实际退款较多，退款可来自往日小票'});
  }
  if (comparison.change?.entries<0) {
    notices.push({code:'FOOTFALL_FELL',value:comparison.change.entries,
      explanation:comparison.explanation});
  }
  return notices;
}

function linksOf(campaigns) {
  return campaigns.flatMap(item => item.links ?? []);
}

function campaignView(definition,registry,storeId,day,ownRows) {
  const rows = marketRows(registry);
  const sealed = sealedSource(registry);
  const ledger = tradeLedger(ownRows);
  const perStore = new Map();
  const views = campaignLedger(definition,rows,ledger,{
    sealed,ledgers:new Proxy(perStore,{
      get(target,key) {
        if (!target.has(key)) target.set(key,tradeLedger(rows.filter(row => row.store===key)));
        return target.get(key);
      },
    }),
  });
  return campaignDay(definition,views,storeId,day);
}

export function storeView(definition,registry,storeId,day) {
  date(day);
  const store = definition.stores.get(storeId);
  requireThat(store,'UNKNOWN_STORE','未登记的门店');
  const rows = contributingRows(registry,storeId);
  const trade = tradeLedger(rows);
  const trades = tradingDay(trade,day);
  const visits = visitsOf(day,store,rows);
  const latest = campaignView(definition,registry,storeId,day,rows);
  const core = coverage(registry,storeId,[day],['pos','traffic']);
  const marketingDay = coverage(registry,storeId,[day],['marketing']);
  const originalDays = [...new Set([...trade.refunds.values()].filter(row => row.day===day)
    .map(row => trade.sales.get(row.sale).day).filter(origin => origin!==day))].sort();
  const linked = coverage(registry,storeId,originalDays,['pos']);
  const previousDay = adjacent(day,-1);
  const previous = coverage(registry,storeId,[previousDay],['traffic']);
  const used = new Map([...core,...marketingDay,...previous,...linked].map(cell => [cell.day+'/'+cell.source,cell]));
  const missing = [...incomplete([...core,...marketingDay,...linked])];
  const issues = [...visits.issues,...trades.unsettled];
  const cross = [];
  for (const item of latest) {
    const cells = coverage(registry,storeId,dateSpan(day,item.through),['pos','marketing']);
    for (const cell of cells) used.set(cell.day+'/'+cell.source,cell);
    const pending = [];
    for (const link of item.links ?? []) {
      if (!link.cross || link.store===storeId) continue;
      const dayCells = coverage(registry,link.store,[link.day],['pos']);
      for (const cell of dayCells) used.set(link.store+'/'+cell.day+'/'+cell.source,cell);
      for (const cell of incomplete(dayCells)) pending.push({store:link.store,...cell});
      cross.push({...link,campaign:item.campaign,from:storeId,state:closed(dayCells) ? 'closed':'provisional'});
    }
    missing.push(...incomplete(cells),...pending);
    issues.push(...item.issues);
    item.state = closed(cells) && !item.issues.length && !pending.length ? 'closed' : 'provisional';
  }
  const readyTraffic = core.some(cell => cell.source==='traffic' && cell.closed) && !visits.issues.length;
  const readyTrade = core.some(cell => cell.source==='pos' && cell.closed) && !trades.unsettled.length && closed(linked);
  const oldVisits = closed(previous) && readyTraffic ? visitsOf(previousDay,store,rows) : null;
  const comparable = oldVisits && oldVisits.issues.length===0 ? oldVisits : null;
  const compare = compareVisits(comparable,readyTraffic ? visits : null);
  const diagnostics = [...new Map(missing.map(item => [item.day+'/'+item.source,item])).values()];
  const reasons = {missing:diagnostics, issues};
  return {
    store:storeId,region:store.region,day,status:diagnostics.length || issues.length ? 'provisional':'closed',
    footfall:readyTraffic ? visits : null, trade:readyTrade ? trades : null, campaigns:latest,
    observed:{footfall:visits,trade:trades},
    ratios:{ticketsPerVisit:readyTraffic && readyTrade ? rate(trades.receipts,visits.entries) : null},
    comparison:compare,alerts:alerts(readyTraffic ? visits : null,readyTrade ? trades : null,compare),
    reasons, cross,
    inputs:[...used.values()].sort((a,b) => a.store.localeCompare(b.store) ||
      a.day.localeCompare(b.day) || a.source.localeCompare(b.source)),
  };
}

export function partnerSales(report,storeId) {
  const rows = report.cross.filter(link => link.store===storeId && link.confirmed)
    .map(link => ({campaign:link.campaign,from:link.from,day:link.day,sale:link.sale,
      cross:true,state:link.state}));
  return rows.sort((a,b) => a.day.localeCompare(b.day) || a.campaign.localeCompare(b.campaign) ||
    a.sale.localeCompare(b.sale));
}
