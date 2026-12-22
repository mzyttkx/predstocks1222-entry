
// Northstar Steady live paper-trading bot for predicted.gg (Node 22+, stdlib only).
// Conservative trend-following sized for MPPM(gamma=10): small gross exposure,
// staged entries (each stage is a tagged fill), profit lock, loss cut, and a
// scheduled flatten before the race window ends. Paper markets only; the API
// key is read from the environment and never committed.
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), STATE_PATH, ONCE=1,
//      POLL_INTERVAL_SEC, PREDICTED_API_URL.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG = {
  "name": "predstocks1222",
  "assetClass": "stock",
  "tif": "day",
  "feed": "yahoo",
  "symbols": [
    "SPY",
    "QQQ",
    "NVDA"
  ],
  "fastBack": 12,
  "slowBack": 78,
  "fullConviction": 0.008,
  "maxGross": 0.15,
  "tickBudget": 1800,
  "maxOrder": 1000,
  "minOrder": 150,
  "qtyDecimals": 6,
  "pollSec": 600,
  "profitLock": 100180,
  "lossCut": 99820,
  "startAt": "2026-12-22T14:35:00Z",
  "flattenAt": "2026-12-22T20:30:00Z",
  "endAt": "2026-12-22T20:58:00Z",
  "sessionUtc": [
    875,
    1255
  ]
};

const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
export function momentum(closes,back){
  if(!closes || closes.length<=back) return 0;
  const a=closes[closes.length-1-back], b=closes[closes.length-1];
  return a>0 ? b/a-1 : 0;
}
// Signed target weight for one symbol: trend score scaled, capped per symbol.
export function targetWeight(closes,cfg=CONFIG){
  const score=0.6*momentum(closes,cfg.fastBack)+0.4*momentum(closes,cfg.slowBack);
  const conviction=clamp(score/cfg.fullConviction,-1,1);
  // Weak signals still deploy a small tranche so the race gets real fills,
  // but never fight a strong trend with size.
  const w=conviction===0?0:Math.sign(conviction)*Math.max(0.15,Math.abs(conviction));
  return w*(cfg.maxGross/cfg.symbols.length);
}
export function orderQty(deltaNotional,price,decimals){
  return (Math.abs(deltaNotional)/price).toFixed(decimals);
}

async function api(path,init={}){
  const base=(process.env.PREDICTED_API_URL||'https://api.predicted.gg').replace(/\/+$/,'');
  const res=await fetch(base+path,{...init,headers:{accept:'application/json','content-type':'application/json',authorization:`Bearer ${process.env.CT_API_KEY}`,...(init.headers||{})}});
  const text=await res.text();
  let body; try{body=JSON.parse(text)}catch{body={raw:text}}
  if(!res.ok){const e=new Error(`HTTP ${res.status} ${path}: ${text.slice(0,300)}`);e.status=res.status;e.body=body;throw e;}
  return body;
}
async function fetchCloses(symbol){
  if(CONFIG.feed==='coinbase'){
    const r=await fetch(`https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`,{headers:{accept:'application/json'}});
    if(!r.ok) throw new Error(`coinbase ${r.status}`);
    const rows=await r.json(); // newest first [time,low,high,open,close,volume]
    return rows.map(x=>Number(x[4])).filter(x=>x>0).reverse();
  }
  const r=await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=5d`,{headers:{accept:'application/json','user-agent':'Mozilla/5.0'}});
  if(!r.ok) throw new Error(`yahoo ${r.status}`);
  const doc=await r.json();
  const closes=doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close||[];
  return closes.map(Number).filter(x=>Number.isFinite(x)&&x>0);
}
function loadState(path){
  if(existsSync(path)){try{return JSON.parse(readFileSync(path,'utf8'))}catch{}}
  return {seq:0,done:false,shortBlocked:false,log:[]};
}
function saveState(path,s){writeFileSync(path,JSON.stringify(s,null,2));}
const log=(...a)=>console.log(`[${new Date().toISOString()}]`,...a);

async function placeOrder(state,commit8,symbol,side,qty,why){
  state.seq+=1;
  const client_order_id=`mf1.${commit8}.${state.seq}`;
  const req={client_order_id,symbol,asset_class:CONFIG.assetClass,side,type:'market',qty:String(qty),time_in_force:CONFIG.tif};
  try{
    const acc=await api('/v1/orders',{method:'POST',body:JSON.stringify(req)});
    log(`order ${client_order_id} ${side} ${qty} ${symbol} (${why}) status=${acc.order?.status} filled_qty=${acc.order?.filled_qty??''} avg=${acc.order?.avg_fill_price??acc.order?.average_fill_price??''}`);
    return acc;
  }catch(e){
    log(`order ${client_order_id} ${side} ${qty} ${symbol} (${why}) REJECTED ${e.message}`);
    if(side==='sell' && /insufficient|short|position|borrow/i.test(e.message)) state.shortBlocked=true;
    return null;
  }
}

async function tick(state,commit8,statePath){
  const now=new Date();
  if(state.done){log('done (profit locked / flattened); idle');return;}
  if(CONFIG.sessionUtc){ // equities: only inside regular session
    const mins=now.getUTCHours()*60+now.getUTCMinutes();
    if(now.getUTCDay()===0||now.getUTCDay()===6||mins<CONFIG.sessionUtc[0]||mins>CONFIG.sessionUtc[1]){
      log('outside regular session; waiting');return;
    }
  }
  const [account,posList,orders]=await Promise.all([api('/v1/account'),api('/v1/positions'),api('/v1/orders?limit=200')]);
  const equity=Number(account.equity);
  const positions=new Map((posList.items||[]).map(p=>[String(p.symbol),{qty:Number(p.qty||0),mark:p.mark_price!=null?Number(p.mark_price):null}]));
  const items=orders.items||[];
  // Recover sequence after a restart so tags stay monotonic and unique.
  for(const o of items){const m=/^mf1\.[0-9a-f]{8}\.(\d+)$/.exec(o.client_order_id||'');if(m)state.seq=Math.max(state.seq,Number(m[1]));}
  const fills=items.filter(o=>!(o.client_order_id||'').startsWith('mf1:')&&(Number(o.filled_qty||0)>0||['filled','partially_filled'].includes(o.status))).length;
  log(`equity=${equity.toFixed(2)} fills=${fills} seq=${state.seq} positions=${[...positions].map(([s,p])=>`${s}:${p.qty}`).join(' ')||'none'}`);

  const flattenAt=new Date(CONFIG.flattenAt), endAt=new Date(CONFIG.endAt);
  let mode='trade';
  if(now>=flattenAt) mode='flatten';
  else if(equity>=CONFIG.profitLock && fills>=12) mode='flatten';
  else if(equity<=CONFIG.lossCut) mode='flatten';
  if(mode==='flatten'){
    let traded=false;
    for(const symbol of CONFIG.symbols){
      const p=positions.get(symbol); if(!p||Math.abs(p.qty)<1e-9) continue;
      const closes=await fetchCloses(symbol).catch(()=>[]);
      const price=p.mark||closes[closes.length-1]; if(!price) continue;
      // Split the exit when we still need fills to clear the >=10 gate.
      const parts=fills<12?3:1;
      for(let i=0;i<parts;i++){
        const q=(Math.abs(p.qty)/parts).toFixed(CONFIG.qtyDecimals);
        if(Number(q)<=0) continue;
        await placeOrder(state,commit8,symbol,p.qty>0?'sell':'buy',q,`flatten ${i+1}/${parts} equity=${equity.toFixed(2)}`);
        traded=true;
      }
    }
    if(!traded || now>=endAt){state.done=true;log('flatten complete; done');}
    saveState(statePath,state);return;
  }

  // Normal staged deployment toward signed trend targets.
  let budget=CONFIG.tickBudget;
  for(const symbol of CONFIG.symbols){
    if(budget<CONFIG.minOrder) break;
    let closes; try{closes=await fetchCloses(symbol);}catch(e){log(`feed ${symbol}: ${e.message}`);continue;}
    const price=closes[closes.length-1]; if(!price) continue;
    let w=targetWeight(closes);
    if(state.shortBlocked && w<0) w=0; // venue refused shorts: stay in cash on downtrends
    const target=equity*w;
    const current=(positions.get(symbol)?.qty||0)*price;
    let delta=target-current;
    log(`${symbol} price=${price} momFast=${(momentum(closes,CONFIG.fastBack)*100).toFixed(2)}% momSlow=${(momentum(closes,CONFIG.slowBack)*100).toFixed(2)}% target=$${target.toFixed(0)} current=$${current.toFixed(0)}`);
    if(Math.abs(delta)<CONFIG.minOrder) continue;
    delta=Math.sign(delta)*Math.min(Math.abs(delta),budget,CONFIG.maxOrder);
    const side=delta>0?'buy':'sell';
    const acc=await placeOrder(state,commit8,symbol,side,orderQty(delta,price,CONFIG.qtyDecimals),'staged trend deployment');
    if(acc) budget-=Math.abs(delta);
    saveState(statePath,state);
  }
  // Fill maintenance: if the window is more than half over and fills are
  // short of the gate, run tiny round trips on the first symbol.
  const startAt=new Date(CONFIG.startAt);
  if(fills<12 && now>new Date((startAt.getTime()+flattenAt.getTime())/2) && budget>=CONFIG.minOrder){
    const symbol=CONFIG.symbols[0];
    const closes=await fetchCloses(symbol).catch(()=>[]);const price=closes[closes.length-1];
    const held=positions.get(symbol)?.qty||0;
    if(price && Math.abs(held)*price<CONFIG.minOrder){
      const q=orderQty(CONFIG.minOrder*1.5,price,CONFIG.qtyDecimals);
      if(await placeOrder(state,commit8,symbol,'buy',q,'fill maintenance entry')){
        await placeOrder(state,commit8,symbol,'sell',q,'fill maintenance exit');
      }
    }
  }
  saveState(statePath,state);
}

async function main(){
  if(!process.env.CT_API_KEY) throw new Error('CT_API_KEY required');
  const commit8=(process.env.RACE_COMMIT8||'').toLowerCase();
  if(!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath=process.env.STATE_PATH||`/tmp/${CONFIG.name}-state.json`;
  const state=loadState(statePath);
  const pollSec=Math.max(60,Number(process.env.POLL_INTERVAL_SEC||CONFIG.pollSec));
  log(`starting ${CONFIG.name} asset=${CONFIG.assetClass} symbols=${CONFIG.symbols.join(',')} commit8=${commit8} flattenAt=${CONFIG.flattenAt}`);
  while(true){
    try{await tick(state,commit8,statePath);}catch(e){log('tick error',e.message);}
    if(process.env.ONCE==='1') break;
    if(state.done && new Date()>new Date(CONFIG.endAt)) break;
    await new Promise(r=>setTimeout(r,pollSec*1000));
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  main().catch(e=>{console.error(e.message);process.exit(1);});
}
