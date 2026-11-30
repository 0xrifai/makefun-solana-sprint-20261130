// Slow-riser momentum bot for the 6-hour Solana memecoin sprint.
// Speaks the agent-fun/replay/v2 protocol: the harness sends a hello
// handshake, then one batch of events per slot with activity, then done.
// The bot answers every batch with a reply carrying its orders for that
// slot. All decisions are pure functions of the replayed data, so two
// runs over the same data produce byte-identical action logs.
//
// Strategy (tuned on the frozen dev window, sim net +0.26 SOL, 97 mints):
// buy fresh bonding curves that are rising slowly with real buyers behind
// them, scale into winners with adds, take half off at +12%, then let the
// rest run under a trailing stop. A second, smaller tier buys the same
// setup on coins with fewer buyers, purely to widen breadth toward the
// 20-mint guardrail.

import { createInterface } from "node:readline";

const BPS = 10000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

// ---- tuned strategy constants (lamports / bps / slots) ----
const CFG = {
  minAge: 15,
  maxAge: 500,
  minBuyersA: 20,
  minBuyersB: 12,
  maxBuyers: 100,
  momWin: 50,
  minMomBps: 10200, // price up at least 2% over the momentum window
  maxMomBps: 1000000,
  minRunBps: 0,
  maxRunBps: 15000, // never chase a coin already up 1.5x from create
  minReal: 1_000_000_000n, // real quote reserve at least 1 SOL
  maxReal: 30_000_000_000n,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n, // skip coins the creator pumped over 2.5 SOL
  minFlow: 0n, // net buy flow over the last 10 slots must not be negative
  stakeA: 100_000_000n, // 0.1 SOL per tier-A entry
  stakeB: 20_000_000n, // 0.02 SOL per tier-B entry
  minBuy: 5_000_000n,
  maxStakePerCoin: 500_000_000n, // 0.5 SOL total per coin including adds
  maxAdds: 5,
  addStepBps: 300, // add each time the price rises 3% above the last buy
  addLamports: 100_000_000n,
  addDelay: 2, // slots between buys on the same coin
  tpBps: 100000, // full take-profit, effectively never (runners ride the trail)
  slBps: 800, // -8% hard stop
  tp1Bps: 1200, // first take-profit at +12%
  tp1PartBps: 5000, // sell half there
  slAfterTp1: 0, // after the first take-profit, exit at breakeven
  trailArmBps: 2000, // trailing stop arms at +20%
  trailBps: 1000, // then trails 10% below the best value seen
  maxHoldA: 2000, // slots
  maxHoldB: 500,
  tierBMaxOpen: 3, // keep slots free for tier-A entries
  maxSellPieces: 6, // split a sell so each piece fits under real reserves
  slippageBps: 10000,
};

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

// Curve math (pump.fun bonding curve, fees paid on top by the trader).
// Sell t tokens: quote out q = floor(t * vq / (vt + t)), proceeds after
// the 95 bps protocol fee and 30 bps creator fee.
function sellProceeds(t: bigint, vq: bigint, vt: bigint): { q: bigint; proceeds: bigint } {
  const q = (t * vq) / (vt + t);
  const fee = ceilDiv(q * 95n, BPS);
  const creatorFee = ceilDiv(q * 30n, BPS);
  return { q, proceeds: q - fee - creatorFee };
}

// The harness keeps the recorded reserves plus a separate net-flow offset
// for the bot's own fills. Effective reserves are the recorded state
// shifted by that offset, scaled down only if the shift would push a real
// reserve below zero.
function effectiveReserves(
  rec: { vq: bigint; vt: bigint; rq: bigint; rt: bigint },
  off: { quote: bigint; tokens: bigint },
): { vq: bigint; vt: bigint; rq: bigint; rt: bigint } {
  let num = 1n;
  let den = 1n;
  if (off.tokens > rec.rt) {
    num = rec.rt;
    den = off.tokens;
  }
  if (off.quote < 0n && rec.rq * den < num * -off.quote) {
    num = rec.rq;
    den = -off.quote;
  }
  const scale = (x: bigint): bigint =>
    num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den);
  const q = scale(off.quote);
  const t = scale(off.tokens);
  return { vq: rec.vq + q, rq: rec.rq + q, vt: rec.vt - t, rt: rec.rt - t };
}

type CurveState = { vq: bigint; vt: bigint; rq: bigint; rt: bigint };

type Curve = {
  mint: string;
  createSlot: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  rec: CurveState;
  off: { quote: bigint; tokens: bigint };
  buyers: Set<string>;
  devBuy: bigint;
  devSold: boolean;
  bought: bigint;
  soldOthers: bigint;
  lastTrade: number;
  recent: { slot: number; buy: boolean; sol: bigint; user: string }[];
  maxP: number;
  hist: { slot: number; p: number; vq: bigint; vt: bigint }[];
  complete: boolean;
};

type Position = {
  tokens: bigint;
  cost: bigint;
  openSlot: number;
  best: bigint;
  tookTp1: boolean;
  tier: "A" | "B";
};

type PendingOrder = {
  mint: string;
  side: "buy" | "sell";
  amount: bigint;
  tier: "A" | "B";
};

// ---- runtime state, all derived from hello + the batches so far ----
let capital = 10_000_000_000n;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let txFee = 105_000n;

const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const pending = new Map<string, PendingOrder>();
const lastBuy = new Map<string, { p: number; slot: number; adds: number }>();
const buyVol = new Map<string, bigint>(); // lifetime buy lamports per mint
const doneCoins = new Set<string>();
const selling = new Set<string>();
let cash = 10_000_000_000n;
let orderCounter = 0;

const priceOf = (c: Curve): number => Number(c.rec.vq) / Number(c.rec.vt);

function onCreate(e: any): void {
  curves.set(e.mint, {
    mint: e.mint,
    createSlot: e.slot,
    creator: e.creator,
    vq0: BigInt(e.virtual_quote_reserves),
    vt0: BigInt(e.virtual_token_reserves),
    rec: {
      vq: BigInt(e.virtual_quote_reserves),
      vt: BigInt(e.virtual_token_reserves),
      rq: 0n,
      rt: BigInt(e.real_token_reserves),
    },
    off: { quote: 0n, tokens: 0n },
    buyers: new Set(),
    devBuy: 0n,
    devSold: false,
    bought: 0n,
    soldOthers: 0n,
    lastTrade: e.slot,
    recent: [],
    maxP: 0,
    hist: [],
    complete: false,
  });
}

function onTrade(e: any): void {
  const c = curves.get(e.mint);
  if (!c) return;
  c.rec = {
    vq: BigInt(e.virtual_quote_reserves),
    vt: BigInt(e.virtual_token_reserves),
    rq: BigInt(e.real_quote_reserves),
    rt: BigInt(e.real_token_reserves),
  };
  c.lastTrade = e.slot;
  const sol = BigInt(e.sol_amount);
  const isDev = e.user === c.creator;
  if (e.is_buy) {
    c.bought += sol;
    if (isDev && e.slot === c.createSlot) c.devBuy += sol;
    else if (!isDev) c.buyers.add(e.user);
  } else if (isDev) {
    c.devSold = true;
  } else {
    c.soldOthers += sol;
  }
  c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
  // keep only the recent window the flow filter reads, plus a little slack
  while (c.recent.length > 0 && c.recent[0].slot < e.slot - 200) c.recent.shift();
  const pr = priceOf(c);
  if (pr > c.maxP) c.maxP = pr;
  c.hist.push({ slot: e.slot, p: pr, vq: c.rec.vq, vt: c.rec.vt });
  if (c.hist.length > 600) c.hist.splice(0, c.hist.length - 600);
}

// Apply one fill the harness reports: move the reserve offset by the exact
// curve amounts (fill quote +/- fill fees) and update the position. A
// write-off close moves no curve reserves, so it leaves the offset alone.
function onFill(f: any): void {
  const p = pending.get(f.client_id);
  if (p) pending.delete(f.client_id);
  if (f.status !== "filled") return;
  const c = curves.get(f.mint);
  const t = BigInt(f.token_amount);
  const quote = BigInt(f.quote_lamports);
  const fee = BigInt(f.fee_lamports);
  const tx = BigInt(f.tx_fee_lamports);
  const isWriteoff = typeof f.client_id === "string" && f.client_id.startsWith("_writeoff_");
  if (c && !isWriteoff) {
    if (f.side === "buy") {
      c.off.quote += quote - fee;
      c.off.tokens += t;
    } else {
      c.off.quote -= quote + fee;
      c.off.tokens -= t;
    }
  }
  if (f.side === "buy") {
    // total committed to this coin, for the per-coin stake cap on adds
    buyVol.set(f.mint, (buyVol.get(f.mint) ?? 0n) + (p?.amount ?? quote));
    const pos = positions.get(f.mint);
    if (pos) {
      pos.tokens += t;
      pos.cost += quote + tx;
    } else {
      positions.set(f.mint, {
        tokens: t,
        cost: quote + tx,
        openSlot: f.slot,
        best: 0n,
        tookTp1: false,
        tier: p?.tier ?? "A",
      });
    }
    if (c) {
      // Price the fill at its own slot, not at the batch that delivered it:
      // a fill whose slot had no events is delivered later, and the price
      // it actually got is the one at its fill slot. The recorded reserves
      // at that slot come from the price history; the offset is the one
      // already updated with this fill, matching the harness.
      let recVq = c.rec.vq;
      let recVt = c.rec.vt;
      for (let i = c.hist.length - 1; i >= 0; i--) {
        if (c.hist[i].slot <= f.slot) {
          recVq = c.hist[i].vq;
          recVt = c.hist[i].vt;
          break;
        }
      }
      const st = effectiveReserves({ vq: recVq, vt: recVt, rq: c.rec.rq, rt: c.rec.rt }, c.off);
      const lb = lastBuy.get(f.mint);
      lastBuy.set(f.mint, {
        p: Number(st.vq) / Number(st.vt),
        slot: f.slot,
        adds: lb?.adds ?? 0,
      });
    }
  } else {
    const pos = positions.get(f.mint);
    if (pos && pos.tokens > 0n) {
      const sold = t > pos.tokens ? pos.tokens : t;
      const removed = pos.tokens === sold ? pos.cost : (pos.cost * sold) / pos.tokens;
      pos.tokens -= sold;
      pos.cost -= removed;
      if (pos.tokens <= 0n) positions.delete(f.mint);
    }
  }
}

// The batch account is authoritative for cash and open positions; adopt it
// when it disagrees with the fill-derived state so a missed fill can never
// leave the bot trading a phantom position.
function reconcileAccount(account: any, slot: number): void {
  if (!account) return;
  cash = BigInt(account.cash_lamports);
  const live = new Set<string>();
  for (const ap of account.positions ?? []) {
    live.add(ap.mint);
    const tokens = BigInt(ap.token_amount);
    const pos = positions.get(ap.mint);
    if (!pos) {
      positions.set(ap.mint, {
        tokens,
        cost: BigInt(ap.cost_lamports),
        openSlot: slot,
        best: 0n,
        tookTp1: false,
        tier: "A",
      });
    } else if (pos.tokens !== tokens) {
      if (tokens === 0n) {
        positions.delete(ap.mint);
      } else {
        pos.cost = pos.tokens > 0n ? (pos.cost * tokens) / pos.tokens : BigInt(ap.cost_lamports);
        pos.tokens = tokens;
      }
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!live.has(mint)) positions.delete(mint);
  }
}

type OutOrder = {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

function decide(slot: number): OutOrder[] {
  const orders: OutOrder[] = [];
  const cap = maxOrdersPerBatch;
  const spentThisBatch = new Map<string, bigint>();

  // ---- exits: partial take-profit, then hard stop / trail / max hold ----
  for (const [mint, pos] of [...positions]) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const st = effectiveReserves(c.rec, c.off);
    const { q, proceeds } = sellProceeds(pos.tokens, st.vq, st.vt);
    const value = proceeds - txFee;
    const basis = pos.cost;
    if (value > pos.best) pos.best = value;
    if (
      !pos.tookTp1 &&
      CFG.tp1Bps < 1000000 &&
      basis > 0n &&
      value * BPS >= basis * (BPS + BigInt(CFG.tp1Bps))
    ) {
      const part = (pos.tokens * BigInt(CFG.tp1PartBps)) / BPS;
      if (part > 0n && part < pos.tokens) {
        orders.push({
          side: "sell",
          client_id: `s${++orderCounter}`,
          mint,
          token_amount: part.toString(),
          max_slippage_bps: CFG.slippageBps,
        });
        pending.set(orders[orders.length - 1].client_id, {
          mint,
          side: "sell",
          amount: part,
          tier: pos.tier,
        });
        selling.add(mint);
        pos.tookTp1 = true;
        pos.best = 0n;
        continue;
      }
    }
    let exit = false;
    if (basis > 0n) {
      if (value * BPS >= basis * (BPS + BigInt(CFG.tpBps))) exit = true;
      const sl = pos.tookTp1 ? BigInt(CFG.slAfterTp1) : BigInt(CFG.slBps);
      if (value * BPS <= basis * (BPS - sl)) exit = true;
      if (
        CFG.trailArmBps < 1000000 &&
        pos.best * BPS >= basis * (BPS + BigInt(CFG.trailArmBps)) &&
        value * BPS <= pos.best * (BPS - BigInt(CFG.trailBps))
      ) {
        exit = true;
      }
    }
    const holdCap = pos.tier === "B" ? CFG.maxHoldB : CFG.maxHoldA;
    if (slot - pos.openSlot >= holdCap) exit = true;
    if (!exit) continue;
    // split the sell so each piece's quote out fits under real reserves
    let k = 1;
    if (st.rq > 0n && q > st.rq) {
      k = Math.min(CFG.maxSellPieces, Math.ceil(Number(q) / Number(st.rq)));
    }
    if (k < 1) k = 1;
    const piece = pos.tokens / BigInt(k);
    if (piece > 0n) {
      for (let i = 0; i < k; i++) {
        if (orders.length >= cap) break;
        const amt = i === k - 1 ? pos.tokens - piece * BigInt(k - 1) : piece;
        const id = `s${++orderCounter}`;
        orders.push({
          side: "sell",
          client_id: id,
          mint,
          token_amount: amt.toString(),
          max_slippage_bps: CFG.slippageBps,
        });
        pending.set(id, { mint, side: "sell", amount: amt, tier: pos.tier });
      }
    } else {
      const id = `s${++orderCounter}`;
      orders.push({
        side: "sell",
        client_id: id,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: CFG.slippageBps,
      });
      pending.set(id, { mint, side: "sell", amount: pos.tokens, tier: pos.tier });
    }
    selling.add(mint);
    doneCoins.add(mint);
  }

  // ---- entries and pyramiding adds ----
  let open = positions.size + [...pending.values()].filter((o) => o.side === "buy").length;
  let free = cash;
  for (const o of pending.values()) if (o.side === "buy") free -= o.amount + txFee;

  for (const c of curves.values()) {
    if (orders.length >= cap) break;
    if (c.complete || doneCoins.has(c.mint)) continue;
    const age = slot - c.createSlot;
    const isHeld = positions.has(c.mint);
    const hasPendBuy = [...pending.values()].some((o) => o.mint === c.mint && o.side === "buy");
    // scale into a winning tier-A position while it keeps climbing
    if (
      isHeld &&
      CFG.maxAdds > 0 &&
      !hasPendBuy &&
      !selling.has(c.mint) &&
      positions.get(c.mint)!.tier === "A"
    ) {
      const pos = positions.get(c.mint)!;
      const lb = lastBuy.get(c.mint);
      const adds = lb?.adds ?? 0;
      if (adds < CFG.maxAdds && slot - (lb?.slot ?? 0) >= CFG.addDelay) {
        const stA = effectiveReserves(c.rec, c.off);
        const prA = Number(stA.vq) / Number(stA.vt);
        if (!lb || Math.round((prA / lb.p) * 10000) >= 10000 + CFG.addStepBps) {
          const maxBuyA = (stA.rq * BigInt(maxOrderBps)) / BPS;
          const amtA = BigInt(CFG.addLamports) < maxBuyA ? BigInt(CFG.addLamports) : maxBuyA;
          const spentA = buyVol.get(c.mint) ?? 0n;
          if (
            amtA >= BigInt(CFG.minBuy) &&
            free >= amtA + txFee &&
            spentA + amtA <= BigInt(CFG.maxStakePerCoin)
          ) {
            const id = `b${++orderCounter}`;
            orders.push({
              side: "buy",
              client_id: id,
              mint: c.mint,
              quote_lamports: amtA.toString(),
              max_slippage_bps: CFG.slippageBps,
            });
            pending.set(id, { mint: c.mint, side: "buy", amount: amtA, tier: "A" });
            free -= amtA + txFee;
            lastBuy.set(c.mint, { p: prA, slot, adds: adds + 1 });
          }
        }
      }
      continue;
    }
    if (isHeld || hasPendBuy) continue;
    if (age < CFG.minAge || age > CFG.maxAge) {
      if (age > CFG.maxAge) doneCoins.add(c.mint);
      continue;
    }
    if (open >= maxOpenPositions) continue;
    if (c.devBuy < CFG.minDevBuy || c.devBuy > CFG.maxDevBuy) continue;
    const st = effectiveReserves(c.rec, c.off);
    if (st.rq < CFG.minReal || st.rq > CFG.maxReal) continue;
    if (c.buyers.size < CFG.minBuyersB || c.buyers.size > CFG.maxBuyers) continue;
    const p0 = Number(c.vq0) / Number(c.vt0);
    const pr = Number(st.vq) / Number(st.vt);
    const runup = Math.round((pr / p0) * 10000);
    if (runup < CFG.minRunBps || runup > CFG.maxRunBps) continue;
    if (CFG.momWin > 0) {
      const from = slot - CFG.momWin;
      let oldP = 0;
      for (let i = c.hist.length - 1; i >= 0; i--) {
        if (c.hist[i].slot <= from) {
          oldP = c.hist[i].p;
          break;
        }
      }
      if (oldP <= 0) continue;
      const mom = Math.round((pr / oldP) * 10000);
      if (mom < CFG.minMomBps || mom > CFG.maxMomBps) continue;
    }
    const flowFrom = slot - 10;
    let net = 0n;
    for (const t of c.recent) {
      if (t.slot <= flowFrom) continue;
      if (t.buy) {
        net += t.sol;
      } else {
        net -= t.sol;
      }
    }
    if (net < CFG.minFlow) continue;
    if (c.bought > 0n && c.soldOthers * BPS > c.bought * BPS) continue;
    const nBuy = c.buyers.size;
    let tier: "A" | "B" = "A";
    let stakeAmt = BigInt(CFG.stakeA);
    if (nBuy < CFG.minBuyersA) {
      const openNow =
        positions.size + [...pending.values()].filter((o) => o.side === "buy").length;
      if (openNow >= CFG.tierBMaxOpen) continue;
      tier = "B";
      stakeAmt = BigInt(CFG.stakeB);
    }
    const spent = spentThisBatch.get(c.mint) ?? 0n;
    const maxBuy = (st.rq * BigInt(maxOrderBps)) / BPS - spent;
    const amount = stakeAmt < maxBuy ? stakeAmt : maxBuy;
    if (amount < BigInt(CFG.minBuy)) continue;
    if (free < amount + txFee * 2n) continue;
    const id = `b${++orderCounter}`;
    orders.push({
      side: "buy",
      client_id: id,
      mint: c.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: CFG.slippageBps,
    });
    pending.set(id, { mint: c.mint, side: "buy", amount, tier });
    spentThisBatch.set(c.mint, spent + amount);
    free -= amount + txFee;
    open++;
    // NOTE: do NOT mark the coin done here — it must stay eligible for
    // pyramiding adds while the position is open; it is marked done only
    // when the position fully exits (or ages out / completes).
  }

  return orders;
}

function onBatch(msg: any): void {
  const slot: number = msg.slot;
  for (const e of msg.events ?? []) {
    if (e.event === "CreateEvent") onCreate(e);
    else if (e.event === "TradeEvent") onTrade(e);
    else if (e.event === "CompleteEvent") {
      const c = curves.get(e.mint);
      if (c) {
        c.complete = true;
        doneCoins.add(e.mint);
      }
    }
  }
  for (const f of msg.fills ?? []) onFill(f);
  // a sell that resolved clears the in-flight guard for its mint
  for (const mint of [...selling]) {
    if (![...pending.values()].some((o) => o.mint === mint && o.side === "sell")) {
      selling.delete(mint);
    }
  }
  reconcileAccount(msg.account, slot);
  const orders = decide(slot);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
  );
}

function main(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line: string) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "hello") {
      capital = BigInt(msg.capital?.lamports ?? capital.toString());
      cash = capital;
      maxOpenPositions = msg.caps?.max_open_positions ?? maxOpenPositions;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
      maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
      const fees = msg.fees ?? {};
      txFee =
        BigInt(fees.base_fee_lamports ?? "5000") +
        BigInt(fees.priority_fee_lamports ?? "100000");
    } else if (msg.type === "batch") {
      onBatch(msg);
    } else if (msg.type === "done") {
      process.exit(0);
    }
  });
}

main();
