function num(v, d) {
  var n = Number(v);
  return isFinite(n) ? n : d;
}

var CFG = {
  minScore: 70,
  minPct24: 2,
  maxPct24: 30,
  minRsi1h: 50,
  maxRsi1h: 70,
  minAtr4h: 1,
  maxAtr4h: 7,
  minExt1h: -0.02,
  maxExt1h: 0.06,
  maxSpreadBps: 15,
  minVolUsd: 750000,
  require4hTrend: false,
  require1hTrend: false,
  require1dTrend: false,
  excludeFlags: ['parabolic', 'wide-spread', 'overbought-1h'],
  sizePct: 100,
  maxPositions: 1,
  maxEntriesPerDay: 2,
  entryOrder: 'passive',
  tpAtrMult: 2.5,
  slAtrMult: 1.5,
  stopLimitGapPct: 0,
  goalCushionPct: 0.8,
  dailyStopPct: 2.0,
  reentryCooldownMin: 60,
  cutoffUtcHour: 16
};

var state = {
  day: '',
  entries: 0,
  locked: false,
  halted: false,
  lastHeld: {},
  bannedUntil: {}
};

module.exports = {
  meta: {
    name: 'selective-momentum-atr7',
    description: 'Selective full-size momentum entries on the top-12 scan: score>=70, 24h change 2-30%, RSI(1h) 50-70, ATR(4h) 1-7%, price -2%..+6% vs EMA20(1h), above 1h EMA50, skip parabolic/wide-spread/overbought-1h; passive bid entry; TP 2.5xATR4h, SL 1.5xATR1h; daily goal lock at +6.8% and daily loss stop at -2.0%. Ignores dust/stable holdings and flattens legacy trailing positions once on activation.'
  },
  scanTopN: 12,
  settingsPatch: {
    cycleMinutes: 5,
    policy: {
      matrix: {
        'entry.new': 'auto',
        'position.add': 'auto',
        'exit.toUsdc': 'auto',
        'exit.market': 'auto',
        'stop.ratchet': 'auto',
        'tp.set': 'auto',
        'protect.position': 'auto'
      },
      caps: {
        maxPositions: 12,
        maxPositionPct: 100,
        maxOrderUsdc: 0,
        autoEntryMaxUsdc: 0,
        highVolSharePct: 0,
        dailyLossPct: 99,
        cooldownMinutes: 0,
        minScore: 0,
        minRiskReward: 0,
        trailMinStepPct: 0.001,
        entryOrderTtlMinutes: 2
      },
      overdrive: {
        floorEnabled: false
      }
    }
  },
  decide: function (input, lib) {
    var day = input.day || {};
    var positions = input.positions || [];
    var candidates = input.candidates || [];
    var now = num(input.now, 0);
    var products = input.products || {};
    var fees = input.fees || { maker: 0.0025, taker: 0.005 };

    if (state.day !== day.date) {
      state.day = day.date;
      state.entries = 0;
      state.locked = false;
      state.halted = false;
      state.lastHeld = {};
      state.bannedUntil = {};
    }

    // Only genuinely tradable, non-stable positions count; dust/untradable holdings (e.g. old
    // airdrops or stablecoins) must never block entries or consume the single position slot.
    var managed = [];
    var held = {};
    for (var i = 0; i < positions.length; i++) {
      var pos0 = positions[i];
      if (!pos0 || !pos0.product || !(num(pos0.qty, 0) > 0)) continue;
      var prod0 = products[pos0.product] || (lib.product ? lib.product(pos0.product) : null);
      if (!prod0) continue;
      if (lib.isDustPosition && lib.isDustPosition(pos0)) continue;
      var base0 = String(pos0.product).split('-')[0];
      if (lib.STABLECOINS && lib.STABLECOINS.indexOf(base0) >= 0) continue;
      managed.push({ pos: pos0, prod: prod0 });
      held[pos0.product] = true;
    }
    for (var prod in state.lastHeld) {
      if (state.lastHeld[prod] && !held[prod]) {
        state.bannedUntil[prod] = now + CFG.reentryCooldownMin * 60000;
      }
    }
    state.lastHeld = held;

    var startEq = num(day.startEquity, num(input.equity, 0));
    var pnlPct = num(day.pnlPct, 0);
    var goalPct = num(day.goalValue, 6);
    if (!(goalPct > 0)) goalPct = 6;
    if (!state.locked && pnlPct >= goalPct + CFG.goalCushionPct) state.locked = true;
    if (!state.halted && pnlPct <= -CFG.dailyStopPct) state.halted = true;
    if (day.breakerTriggered === true || day.floorTriggered === true) state.halted = true;

    var intents = [];
    function pushExit(pos, prod, reason) {
      var baseInc = String(prod.base_increment || '1');
      var qty = lib.floorToIncrement(num(pos.qty, 0), baseInc);
      if (!(qty > 0)) return;
      intents.push({
        kind: 'exit.toUsdc',
        product: pos.product,
        params: { baseSize: qty },
        reason: reason,
        summary: 'Exit ' + pos.product + ' to USDC'
      });
    }
    if (state.locked || state.halted) {
      for (var pi = 0; pi < managed.length; pi++) {
        pushExit(managed[pi].pos, managed[pi].prod, state.locked ? 'Daily goal locked' : 'Daily loss stop');
      }
      return { intents: intents, trailing: {}, overdrive: false, breaker: false, floorBreach: false };
    }

    // One-time transition from the previous built-in strategy: its positions carry a trailing
    // trailPct; positions opened by this module never do. Flatten legacy positions before the
    // first new entry so the strategy starts from the cash-only state it was benchmarked on.
    var hasLegacy = false;
    for (var li = 0; li < managed.length; li++) {
      var tr0 = managed[li].pos.trailing;
      if (tr0 && num(tr0.trailPct, 0) > 0) {
        hasLegacy = true;
        break;
      }
    }
    if (hasLegacy) {
      for (var lj = 0; lj < managed.length; lj++) {
        pushExit(managed[lj].pos, managed[lj].prod, 'Legacy position cleanup before selective-momentum entry');
      }
      return { intents: intents, trailing: {}, overdrive: false, breaker: false, floorBreach: false };
    }

    if (input.positionsOnly) {
      return { intents: [], trailing: {}, overdrive: false, breaker: false, floorBreach: false };
    }

    var hour = new Date(now).getUTCHours();
    if (hour < 0 || hour >= CFG.cutoffUtcHour) {
      return { intents: [], trailing: {}, overdrive: false, breaker: false, floorBreach: false };
    }
    if (state.entries >= CFG.maxEntriesPerDay) {
      return { intents: [], trailing: {}, overdrive: false, breaker: false, floorBreach: false };
    }

    var openBuy = {};
    var openCount = 0;
    var orders = input.openOrders || [];
    for (var oi = 0; oi < orders.length; oi++) {
      var o = orders[oi];
      if (o && o.side === 'BUY' && o.status === 'OPEN' && o.productId) {
        openBuy[o.productId] = true;
        openCount++;
      }
    }
    if (managed.length + openCount >= CFG.maxPositions) {
      return { intents: [], trailing: {}, overdrive: false, breaker: false, floorBreach: false };
    }

    var pending = {};
    var pk = input.pendingKeys || [];
    for (var ki = 0; ki < pk.length; ki++) pending[pk[ki]] = true;

    function eligible(c) {
      if (!c || !c.product) return false;
      if (held[c.product] || openBuy[c.product]) return false;
      if (pending['entry.new:' + c.product]) return false;
      var until = num(state.bannedUntil[c.product], 0);
      if (until > now) return false;
      if (lib.isCandidateRiskOff && lib.isCandidateRiskOff(c)) return false;
      var score = num(c.score, -1);
      if (score < CFG.minScore) return false;
      var spread = num(c.spreadBps, 999);
      if (spread > CFG.maxSpreadBps) return false;
      var vol = num(c.volUsd, 0);
      if (vol < CFG.minVolUsd) return false;
      var pct = num(c.pct24, 0);
      if (pct < CFG.minPct24 || pct > CFG.maxPct24) return false;
      var flags = c.flags || [];
      for (var fi = 0; fi < flags.length; fi++) {
        if (CFG.excludeFlags.indexOf(flags[fi]) >= 0) return false;
      }
      var m = c.metrics || {};
      var rsi1 = num(m.rsi1h, 50);
      if (rsi1 < CFG.minRsi1h || rsi1 > CFG.maxRsi1h) return false;
      var atr4 = num(m.atrPct4h, 0);
      if (atr4 < CFG.minAtr4h || atr4 > CFG.maxAtr4h) return false;
      var e20 = num(m.ema20_1h, 0);
      if (e20 > 0) {
        var ext = num(c.price, 0) / e20 - 1;
        if (ext < CFG.minExt1h || ext > CFG.maxExt1h) return false;
      } else return false;
      if (CFG.require1hTrend) {
        var e50_1 = num(m.ema50_1h, 0);
        if (!(e50_1 > 0 && e20 > e50_1 && num(c.price, 0) > e50_1)) return false;
      }
      if (CFG.require4hTrend) {
        var e20_4 = num(m.ema20_4h, 0);
        var e50_4 = num(m.ema50_4h, 0);
        if (!(e20_4 > 0 && e50_4 > 0 && e20_4 > e50_4 && num(c.price, 0) > e50_4)) return false;
      }
      if (CFG.require1dTrend) {
        var e20_d = num(m.ema20_1d, 0);
        var e50_d = num(m.ema50_1d, 0);
        if (!(e20_d > 0 && e50_d > 0 && e20_d > e50_d)) return false;
      }
      return true;
    }

    var filtered = [];
    for (var ci = 0; ci < candidates.length; ci++) {
      if (eligible(candidates[ci])) filtered.push(candidates[ci]);
    }
    filtered.sort(function (a, b) {
      return num(b.pct24, 0) - num(a.pct24, 0) || num(b.score, 0) - num(a.score, 0);
    });

    var equity = num(input.equity, 0);
    var usdcAvail = num(input.usdcAvailable, 0);
    for (var fi2 = 0; fi2 < filtered.length; fi2++) {
      var c = filtered[fi2];
      var prod = products[c.product] || (lib.product ? lib.product(c.product) : null);
      if (!prod) continue;
      var priceInc = String(prod.price_increment || '0.000001');
      var baseInc2 = String(prod.base_increment || '1');
      var mark = num(c.price, num(c.proposal && c.proposal.entry, 0));
      if (!(mark > 0)) continue;
      var entry = CFG.entryOrder === 'aggressive'
        ? lib.ceilToIncrement(num(c.ask, mark), priceInc)
        : lib.floorToIncrement(num(c.bid, mark), priceInc);
      if (!(entry > 0)) continue;
      var atr1 = num(c.metrics && c.metrics.atrPct1h, 1.5) / 100 * entry;
      var atr4 = num(c.metrics && c.metrics.atrPct4h, 2) / 100 * entry;
      if (!(atr1 > 0)) atr1 = entry * 0.015;
      if (!(atr4 > 0)) atr4 = entry * 0.02;
      var takeProfit = lib.ceilToIncrement(entry + CFG.tpAtrMult * atr4, priceInc);
      var stopTrigger = lib.floorToIncrement(entry - CFG.slAtrMult * atr1, priceInc);
      var stopLimit = lib.floorToIncrement(stopTrigger * (1 - CFG.stopLimitGapPct), priceInc);
      if (!(takeProfit > entry && stopTrigger > 0 && stopTrigger < entry && stopLimit > 0 && stopLimit <= stopTrigger)) continue;
      var stopRiskPct = ((entry - stopTrigger) / entry) * 100;
      if (stopRiskPct < 0.5 || stopRiskPct > 8.5) continue;
      var budget = Math.min(usdcAvail, equity * CFG.sizePct / 100, equity * num(input.settings.policy.caps.maxPositionPct, 100) / 100);
      if (!(budget >= 1)) continue;
      var postOnly = CFG.entryOrder === 'passive';
      var feeRate = postOnly ? num(fees.maker, 0.0025) : num(fees.taker, 0.005);
      var size = lib.affordableQty(budget, entry, feeRate, baseInc2);
      var baseMin = num(prod.base_min_size, num(baseInc2, 1));
      var quoteMin = num(prod.quote_min_size, 1);
      if (!(size > 0) || size < baseMin - 1e-12 || size * entry < quoteMin - 1e-12) continue;
      var notional = size * entry;
      intents.push({
        kind: 'entry.new',
        product: c.product,
        params: {
          baseSize: size,
          limitPrice: entry,
          postOnly: postOnly,
          takeProfitPrice: takeProfit,
          stopTriggerPrice: stopTrigger,
          stopLimitPrice: stopLimit,
          orderUsdc: notional,
          sizeUsdc: notional
        },
        reason: 'Selective momentum: score ' + num(c.score, 0).toFixed(0) + ', pct24 ' + pct(c.pct24) + '%, RSI1h ' + pct(c.metrics.rsi1h) + ', ATR4h ' + pct(c.metrics.atrPct4h) + '%',
        summary: 'Buy ' + size + ' ' + c.product.split('-')[0] + ' @ ' + entry + ' (TP ' + takeProfit + ', SL ' + stopTrigger + ')'
      });
      state.entries++;
      break;
    }
    return { intents: intents, trailing: {}, overdrive: false, breaker: false, floorBreach: false };
  }
};

function pct(v) {
  var n = Number(v);
  return isFinite(n) ? n.toFixed(1) : '0.0';
}
