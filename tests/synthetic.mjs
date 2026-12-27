// Synthetic protocol test: feeds hello + batches to `node main.ts` over
// stdin and checks the replies. Covers flat bars, an uptrend (entries
// expected), a crash (exits / no dip-buying), gaps (missing symbols),
// warm-up bars, and determinism (same input twice -> identical output).
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const CAPITAL = '10000000000'; // 10,000 USDC at 6 decimals

function hello(warmup = 0) {
  const h = {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: SYMBOLS.map((symbol) => ({
      symbol,
      mint: 'So11111111111111111111111111111111111111112',
      price_scale: 9,
      qty_scale: 9,
    })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL },
    bar_interval: '1h',
    first_close_ms: 1767225600000,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  };
  if (warmup > 0) h.warmup_bars = warmup;
  return h;
}

function bar(symbol, seq, price) {
  const p = BigInt(Math.round(price * 1e9)).toString();
  return {
    symbol,
    t: 1767225600000 + seq * 3600000,
    o: p, h: p, l: p, c: p, v: null,
    o_depth: ['9000000000000'],
    c_depth: ['9000000000000'],
  };
}

function batch(seq, prices, positions = []) {
  const bars = Object.entries(prices).map(([s, p]) => bar(s, seq, p));
  const posValue = positions.reduce((a, p) => a + Number(p.cost_quote_units), 0);
  return {
    type: 'batch',
    seq,
    t: 1767225600000 + seq * 3600000,
    bars,
    fills: [],
    account: {
      cash_quote_units: String(Number(CAPITAL) - posValue),
      positions,
      equity_quote_units: CAPITAL,
    },
  };
}

function runBot(lines) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['main.ts'], { cwd: new URL('..', import.meta.url).pathname });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`bot exited ${code}: ${err}`));
      else resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    });
    for (const line of lines) child.stdin.write(JSON.stringify(line) + '\n');
    child.stdin.end();
  });
}

function scenario(priceFn, bars = 40, warmup = 0) {
  const lines = [hello(warmup)];
  for (let seq = 0; seq < bars; seq++) {
    const prices = {};
    for (const s of SYMBOLS) {
      const p = priceFn(s, seq);
      if (p !== null) prices[s] = p;
    }
    lines.push(batch(seq, prices));
  }
  lines.push({ type: 'done', seq: bars, reason: 'end_of_data', account: { cash_quote_units: CAPITAL, positions: [], equity_quote_units: CAPITAL } });
  return lines;
}

// 1. Flat bars: no crash, one reply per batch, no orders (cash default).
{
  const replies = await runBot(scenario(() => 100));
  assert.equal(replies.length, 40);
  // Cash until the guardrail probe floor (seq >= 30, >= 8 trades needed);
  // any late probe buys must be small.
  assert.ok(
    replies.filter((r) => r.seq < 30).every((r) => r.orders.length === 0),
    'flat market must stay in cash before the probe floor',
  );
  for (const o of replies.flatMap((r) => r.orders)) {
    assert.ok(BigInt(o.notional_quote_units) <= BigInt(CAPITAL) / 10n, 'probe buy too large');
  }
  console.log('flat: ok (cash early, only small late probes)');
}

// 2. Steady uptrend in all symbols: confirmed momentum -> buys appear,
//    each within the 25% weight cap, slippage bounded.
{
  const replies = await runBot(scenario((_s, seq) => 100 * Math.pow(1.004, seq)));
  const buys = replies.flatMap((r) => r.orders).filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 3, `expected buys in uptrend, got ${buys.length}`);
  for (const b of buys) {
    assert.ok(BigInt(b.notional_quote_units) <= BigInt(CAPITAL) / 4n, 'buy exceeds 25% cap');
    assert.ok(b.max_slippage_bps <= 100);
  }
  console.log(`uptrend: ok (${buys.length} buys, caps respected)`);
}

// 3. Crash: no dip-buying into a falling market.
{
  const replies = await runBot(scenario((_s, seq) => 100 * Math.pow(0.99, seq)));
  const buys = replies.flatMap((r) => r.orders).filter((o) => o.side === 'buy');
  // Only late probe-mode buys (seq >= 30, small) may appear.
  const early = replies.filter((r) => r.seq < 30).flatMap((r) => r.orders);
  assert.equal(early.length, 0, 'must not buy a crash before probe floor');
  console.log(`crash: ok (no early buys, ${buys.length} late probe buys)`);
}

// 4. Gaps + warm-up: missing symbols and warm-up bars never crash or trade.
{
  const replies = await runBot(scenario((s, seq) => (seq % 5 === 0 && s !== 'SOL' ? null : 100 * Math.pow(1.004, seq)), 30, 10));
  assert.equal(replies.length, 30);
  assert.ok(replies.filter((r) => r.seq < 10).every((r) => r.orders.length === 0), 'warm-up must not trade');
  console.log('gaps+warmup: ok');
}

// 5. Determinism: identical input, byte-identical replies.
{
  const lines = scenario((s, seq) => 100 * Math.pow(1.003, seq) * (1 + 0.01 * Math.sin(seq + s.length)));
  const a = await runBot(lines);
  const b = await runBot(lines);
  assert.deepEqual(a, b);
  console.log('determinism: ok');
}

console.log('all synthetic tests passed');
