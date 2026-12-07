
"""Offline, long-only historical equity order replay using QSTrader 0.3.0.
No network, credentials, live broker, or strategy fitting. Caller supplies
point-in-time signal orders and exact exchange-session opening/closing times.
"""
import json
import math
import re
import hashlib
from datetime import datetime, timezone
import pandas as pd
from qstrader.broker.simulated_broker import SimulatedBroker
from qstrader.broker.fee_model.percent_fee_model import PercentFeeModel
from qstrader.execution.order import Order
from qstrader import settings

UPSTREAM = "4c59e1584e83fcc2be644b820f827c0dd1b45c02"
MAX_SESSIONS = 5000

def require(ok, message):
    if not ok:
        raise ValueError(message)

def exact_keys(value, keys, label):
    require(isinstance(value, dict) and set(value) == set(keys), "Invalid " + label + " fields")

def number(value, lo, hi, name):
    require(type(value) in (int,float) and math.isfinite(value) and lo <= value <= hi, "Invalid " + name)
    return float(value)

def instant(value):
    require(isinstance(value,str) and value.endswith("Z"), "Timestamp must be ISO UTC with Z")
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError as exc:
        raise ValueError("Invalid UTC timestamp") from exc
    require(parsed.utcoffset().total_seconds() == 0, "Timestamp is not UTC")
    return pd.Timestamp(parsed)

class ExactCalendar:
    def __init__(self, opens):
        self.opens=set(opens)
    def is_open_at_datetime(self, dt):
        return dt in self.opens

class ExactPrices:
    def __init__(self, asset, quotes):
        self.asset=asset
        self.quotes=quotes
        self.current=None
    def get_asset_latest_bid_ask_price(self, dt, asset):
        require(asset==self.asset and dt==self.current and dt in self.quotes,"Unknown or noncurrent quote")
        mid,half=self.quotes[dt]
        return (mid*(1-half),mid*(1+half))
    def get_asset_latest_mid_price(self, dt, asset):
        require(asset==self.asset and dt==self.current and dt in self.quotes,"Unknown or noncurrent mark")
        return self.quotes[dt][0]

class ExactFee(PercentFeeModel):
    def calc_total_cost(self, asset, quantity, consideration, broker=None):
        # Upstream rounds its consideration to whole dollars before calling
        # the fee model. Calculate against its exact simulated execution price.
        bid,ask=broker.data_handler.get_asset_latest_bid_ask_price(broker.current_dt,asset)
        return abs(quantity)*(ask if quantity>0 else bid)*self.commission_pct

def run_backtest(req):
    exact_keys(req,["symbol","initial_cash","commission_bps","half_spread_bps","data_source","calendar_source","calendar_sessions","as_of","sessions","orders"],"request")
    symbol=req["symbol"]
    require(isinstance(symbol,str) and re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,15}",symbol),"Invalid equity symbol")
    cash0=number(req["initial_cash"],.01,1e10,"initial_cash")
    fee=number(req["commission_bps"],0,1000,"commission_bps")/10000
    half=number(req["half_spread_bps"],0,1000,"half_spread_bps")/10000
    for k in ["data_source","calendar_source"]:
        require(isinstance(req[k],str) and 0<len(req[k])<=256,"Missing "+k)
    cutoff=instant(req["as_of"])
    ss=req["sessions"]
    require(isinstance(ss,list) and 2<=len(ss)<=MAX_SESSIONS,"Need 2 to 5000 complete sessions")
    sessions=[]; quotes={}; closes=set(); prior=None
    for row in ss:
        exact_keys(row,["open_at","close_at","open","high","low","close","volume"],"session")
        o,c=instant(row["open_at"]),instant(row["close_at"])
        require(o<c<=cutoff and (prior is None or prior<o),"Sessions overlap, unordered or after cutoff")
        require((c-o).total_seconds()<=24*3600,"Session longer than 24 hours")
        vals={k:number(row[k],.000001,1e8,k) for k in ["open","high","low","close"]}
        number(row["volume"],0,1e15,"volume")
        require(vals["low"]<=min(vals["open"],vals["close"])<=max(vals["open"],vals["close"])<=vals["high"],"Invalid OHLC bounds")
        quotes[o]=(vals["open"],half);quotes[c]=(vals["close"],half)
        closes.add(c);prior=c;sessions.append((o,c))
    declared=req["calendar_sessions"]
    require(isinstance(declared,list) and len(declared)==len(sessions),"Calendar/data coverage mismatch")
    expected=[]
    for row in declared:
        exact_keys(row,["open_at","close_at"],"calendar session")
        expected.append((instant(row["open_at"]),instant(row["close_at"])))
    require(expected==sessions,"Exact calendar and price sessions must match")
    orders=req["orders"]; require(isinstance(orders,list) and len(orders)<=len(sessions)-1,"Too many orders")
    planned={}
    for row in orders:
        exact_keys(row,["signal_at","quantity"],"signal order")
        dt=instant(row["signal_at"]); qty=row["quantity"]
        require(dt in closes and dt!=sessions[-1][1],"Order requires a completed signal close and subsequent session")
        require(dt not in planned,"Duplicate signal timestamp")
        require(type(qty) is int and 0<abs(qty)<=10000000,"Quantity must be a nonzero bounded integer")
        planned[dt]=qty
    settings.PRINT_EVENTS=False
    asset="EQ:"+symbol
    prices=ExactPrices(asset,quotes)
    broker=SimulatedBroker(sessions[0][0],ExactCalendar(o for o,c in sessions),prices,account_id="offline",initial_funds=cash0,fee_model=ExactFee(commission_pct=fee))
    broker.create_portfolio("offline");broker.subscribe_funds_to_portfolio("offline",cash0)
    fills=[];rejected=[];curve=[];prev=None
    def quantity():
        h=broker.get_portfolio_as_dict("offline").get(asset)
        return 0 if h is None else h["quantity"]
    def mark(dt):
        prices.current=dt
        broker.update(dt)
    def close_enough(a,b):return math.isclose(a,b,rel_tol=1e-10,abs_tol=1e-7)
    for o,c in sessions:
        prices.current=o
        if prev in planned:
            qty=planned[prev]; before=broker.get_portfolio_cash_balance("offline"); held=quantity()
            bid,ask=prices.get_asset_latest_bid_ask_price(o,asset)
            px=ask if qty>0 else bid
            costs=abs(qty)*px*fee
            reason=None
            if held+qty<0:reason="would_open_short"
            elif qty*px+costs>before:reason="insufficient_cash"
            if reason:
                rejected.append({"signal_at":prev.isoformat(),"execution_at":o.isoformat(),"quantity":qty,"reason":reason})
                mark(o)
            else:
                order_id=hashlib.sha256((symbol+"|"+prev.isoformat()+"|"+str(qty)).encode()).hexdigest()
                broker.submit_order("offline",Order(prev,asset,qty,order_id=order_id))
                mark(o)
                after=broker.get_portfolio_cash_balance("offline")
                require(close_enough(after,before-qty*px-costs) and close_enough(quantity(),held+qty),"Upstream fill reconciliation failed")
                require(after>=-1e-7 and quantity()>=0,"Long-only cash constraint violated")
                fills.append({"signal_at":prev.isoformat(),"execution_at":o.isoformat(),"quantity":qty,"price":px,"fee":costs,"cash_after":after,"order_id":order_id})
        else:
            mark(o)
        mark(c)
        cash=broker.get_portfolio_cash_balance("offline");held=quantity()
        equity=broker.get_portfolio_total_equity("offline")
        require(close_enough(equity,cash+held*quotes[c][0]),"Upstream mark-to-market reconciliation failed")
        curve.append({"at":c.isoformat(),"cash":cash,"quantity":held,"equity":equity})
        prev=c
    require(len(fills)+len(rejected)==len(planned),"Unreconciled signal order")
    return {"mode":"historical-simulation-only","engine":"qstrader","upstream_commit":UPSTREAM,"input_sha256":hashlib.sha256(json.dumps(req,sort_keys=True,separators=(",",":"),allow_nan=False).encode()).hexdigest(),"fills":fills,"rejected":rejected,"equity_curve":curve,"ending_equity":curve[-1]["equity"],"pnl":curve[-1]["equity"]-cash0,"assumptions":{"commission_bps":req["commission_bps"],"half_spread_bps":req["half_spread_bps"],"fill":"next supplied session open","partial_fills":False,"options":False,"shorting":False,"data_source":req["data_source"],"calendar_source":req["calendar_source"]}}

def main():
    import sys
    try:
        req=json.loads(sys.stdin.read())
        result=run_backtest(req)
        print(json.dumps({"ok":True,"result":result},allow_nan=False))
    except (ValueError,TypeError,KeyError,OverflowError) as exc:
        print(json.dumps({"ok":False,"error":str(exc)},allow_nan=False))
        return 1
    return 0

if __name__=="__main__":
    raise SystemExit(main())
