use serde_json::{json, Value};
use std::{env, fs, path::Path};
use volgarden_domain::*;

// The only numeric representation in the file is a base-ten string.
// serde_json can hold unsigned 64-bit integers until this final conversion.
fn decimal_strings(value: &mut Value) {
    match value {
        Value::Number(n) => {
            assert!(n.is_u64() || n.is_i64());
            *value = Value::String(n.to_string());
        }
        Value::Object(object) => object.values_mut().for_each(decimal_strings),
        Value::Array(values) => values.iter_mut().for_each(decimal_strings),
        _ => {}
    }
}

fn case(kind: &str, input: Value, expected: Value) -> Value {
    json!({ "kind":kind, "input":input, "expected":expected })
}

fn flat_ticks(m: &mut MarketState, seconds: u32, price: i64) {
    for t in -i64::from(seconds)..=0 {
        m.record_tick(t, price).unwrap();
    }
}

fn quotes(cases: &mut Vec<Value>) {
    for side in [Side::Storm, Side::Calm] {
        for fee in [0, FEE_PPM, 37_777] {
            let config = Config::new(600, PPM, fee, SEED_MAX).unwrap();
            let mut m = MarketState::with_config(100_000 * SHARE, config);
            let mut p = PlayerState::new(100_000 * SHARE);
            flat_ticks(&mut m, WARMUP_SECONDS, 100);
            m.buy(&mut p, 0, Side::Storm, 1_157 * SHARE + 3, 0).unwrap();
            m.buy(&mut p, 0, Side::Calm, 39 * SHARE + 1, 0).unwrap();
            for sell in [false, true] {
                let held = match side {
                    Side::Storm => p.storm,
                    Side::Calm => p.calm,
                };
                for amount in [
                    0,
                    MIN_TRADE - 1,
                    MIN_TRADE,
                    1_000_001,
                    held / 2,
                    held,
                    u64::MAX,
                ] {
                    let mut input = json!({
                        "side":format!("{side:?}"), "fee_ppm":fee, "balance":p.balance,
                        "storm":p.storm, "calm":p.calm, "storm_reserve":m.storm_reserve,
                        "calm_reserve":m.calm_reserve, "collateral":m.collateral
                    });
                    let (kind, quote) = if sell {
                        input["shares"] = json!(amount);
                        ("quote_sell", m.quote_sell(&p, 89, side, amount))
                    } else {
                        input["amount"] = json!(amount);
                        ("quote_buy", m.quote_buy(&p, 89, side, amount))
                    };
                    let expected = match quote {
                        Ok(q) => {
                            let (mut market, mut player) = (m, p);
                            let execution = if sell {
                                market.sell(&mut player, 89, side, amount, q.out)
                            } else {
                                market.buy(&mut player, 89, side, amount, q.out)
                            };
                            assert_eq!(execution, Ok(q));
                            json!({"fee":q.fee, "out":q.out, "collateral":market.collateral,
                                "storm_reserve":market.storm_reserve, "calm_reserve":market.calm_reserve})
                        }
                        Err(error) => json!({"error":format!("{error:?}")}),
                    };
                    cases.push(case(kind, input, expected));
                }
            }
        }
    }
}

fn payoffs(cases: &mut Vec<Value>) {
    for (v, k) in [
        (0, STRIKE_MIN),
        (1, STRIKE_MAX),
        (1, 3),
        (2, 3),
        (3, 2),
        (2, 1),
        (STRIKE_MIN, STRIKE_MIN),
        (STRIKE_MAX, STRIKE_MAX),
        (STRIKE_MAX, STRIKE_MIN),
        (u64::MAX, 1),
        (u64::MAX, u64::MAX),
        (123_456_789, 987_654_321),
    ] {
        let (storm, calm) = payout_ppm(v, k).unwrap();
        cases.push(case(
            "payout_ppm",
            json!({"v":v,"k":k}),
            json!({"storm_ppm":storm,"calm_ppm":calm}),
        ));
    }
    for (storm, calm, ppm) in [
        (1, 1, 500_000),
        (1, 0, 500_000),
        (0, 1, 0),
        (0, 12, PPM),
        (1_970_295, 0, 500_000),
        (1_234_567, 9_876_543, 216_543),
        (u64::MAX, u64::MAX, 123_456),
    ] {
        cases.push(case(
            "payout",
            json!({"storm":storm,"calm":calm,"storm_ppm":ppm}),
            json!({"amount":payout(storm,calm,ppm).unwrap()}),
        ));
    }
    for (rate, mul) in [
        (0, PPM),
        (STRIKE_MIN - 1, PPM),
        (STRIKE_MIN, PPM),
        (STRIKE_MIN + 1, PPM),
        (987_654_321, 1_333_333),
        (STRIKE_MAX - 1, PPM),
        (STRIKE_MAX, PPM),
        (STRIKE_MAX + 1, PPM),
        (u64::MAX, u64::MAX),
    ] {
        let config = Config::new(600, mul, 0, SEED_MAX).unwrap();
        let mut m = MarketState::with_config(100_000 * SHARE, config);
        flat_ticks(&mut m, WARMUP_SECONDS, 1);
        m.meter.rate = rate;
        m.buy(&mut PlayerState::new(GRANT), 0, Side::Storm, SHARE, 0)
            .unwrap();
        cases.push(case(
            "strike",
            json!({"rate":rate,"strike_mul_ppm":mul}),
            json!({"k":m.k}),
        ));
    }
}

fn settlements(cases: &mut Vec<Value>) {
    for (covered, draw, timeout) in [
        (0, 0, false),
        (99, 0, false),
        (100, 0, true),
        (100, 0, false),
        (107, 29, false),
        (120, 16, false),
        (120, 299, false),
        (120, u64::MAX, false),
    ] {
        let mut m = MarketState::new(100_000 * SHARE);
        let mut a = PlayerState::new(GRANT);
        let mut b = PlayerState::new(GRANT);
        flat_ticks(&mut m, WARMUP_SECONDS, 100_000_000);
        m.meter.rate = 123_456_789;
        m.buy(&mut a, 0, Side::Storm, SHARE + 1, 0).unwrap();
        m.buy(&mut a, 0, Side::Calm, 123_456, 0).unwrap();
        m.buy(&mut b, 0, Side::Calm, 56 * SHARE, 0).unwrap();
        for t in 0..covered {
            m.record_tick(t, 100_000_000 + (t % 7) * 443).unwrap();
        }
        let treasury = m.treasury;
        let action = m.request_bell(120).unwrap();
        let r = if action == BellAction::Voided {
            m.results[1]
        } else if timeout {
            m.void_expired(720).unwrap()
        } else {
            let mut seed = [0; 32];
            seed[..8].copy_from_slice(&draw.to_le_bytes());
            m.ring(1, seed, 120).unwrap()
        };
        let pool = m.treasury - treasury;
        let sums: Vec<_> = m.checkpoints[90..].iter().map(|c| c.sum_sq).collect();
        cases.push(case(
            "settlement",
            json!({
                "covered_seconds":covered,"timeout":timeout, "randomness_u64":draw,
                "k":r.k,"sum_sq_90_to_119":sums, "collateral":pool+r.escrow,
                "storm_reserve":pool+r.escrow-a.storm-b.storm,
                "calm_reserve":pool+r.escrow-a.calm-b.calm,
                "open_positions":r.open_positions
            }),
            json!({"void":r.is_void().unwrap(),"void_reason":r.void_reason,"bell":r.bell,"v":r.v,"storm_ppm":r.storm_ppm,
            "calm_ppm":PPM-r.storm_ppm,"pool":pool,"escrow":r.escrow}),
        ));
        for mut p in [a, b] {
            let current = m.results[1];
            let input = json!({"storm":p.storm,"calm":p.calm,"storm_ppm":r.storm_ppm,
                "balance":p.balance,"invested":p.invested, "proceeds":p.proceeds,
                "escrow":current.escrow,"open_positions":current.open_positions,"treasury":m.treasury});
            let paid = m.harvest(&mut p).unwrap();
            cases.push(case(
                "harvest",
                input,
                json!({
                    "amount":paid, "balance":p.balance, "pnl":p.pnl, "treasury":m.treasury,
                    "escrow":m.results[1].escrow, "open_positions":m.results[1].open_positions
                }),
            ));
        }
    }
}

fn openings(cases: &mut Vec<Value>) {
    // One tick per second at the initial price from -flat_seconds through
    // zero inclusive, then explicit [time, price] pairs and the opening buy.
    for (window, seconds, ticks, buy_at, publication_offset) in [
        (600, 0, vec![[0, 10100], [1, 10100], [3, 10201]], 3, 0),
        (600, 0, vec![[3600, 10060]], 3600, 0),
        (1, 299, vec![[0, 10100]], 0, 0),
        (1, 299, vec![[0, 10100], [1, 10100]], 1, 0),
        (600, 299, vec![[0, 10100], [1, 10100]], -3599, 0),
        (600, 300, vec![[2, 10100]], 2, 0),
        (1800, 300, vec![[3600, 10060]], 3600, 0),
        (600, 299, vec![[0, 10100]], 1, 0),
        (600, 299, vec![[0, 10100], [1, 10100]], 1, 0),
        (600, 300, vec![[2, 10100]], 3, -5),
        (600, 300, vec![[2, 10100]], 4, 0),
        (600, 300, vec![[2, 10100], [4, 10201]], 4, 0),
        (600, 300, vec![[2, 10100], [4, 10201], [4, 10400]], 4, 0),
        (600, 300, vec![[2, 10100]], 9, 2),
        (600, 300, vec![[2, 10100], [9, 10100]], 9, 2),
        (600, 300, vec![[2, 10100]], 10, 2),
    ] {
        let config = Config::new(window, PPM, FEE_PPM, SEED_MAX).unwrap();
        let mut m = MarketState::with_config(100_000 * SHARE, config);
        flat_ticks(&mut m, seconds, 10000);
        for &[t, price] in &ticks {
            m.record_price(t, price, t + publication_offset).unwrap();
        }
        let mut expected = json!({});
        match m.buy(&mut PlayerState::new(GRANT), buy_at, Side::Storm, SHARE, 0) {
            Ok(quote) => {
                expected["opening_rate"] = json!(quote.rate);
                expected["k"] = json!(m.k);
                expected["opened_at"] = json!(m.opened_at);
            }
            Err(error) => expected["error"] = json!(format!("{error:?}")),
        }
        expected["n"] = json!(m.meter.n);
        expected["measured_seconds"] = json!(m.meter.measured_seconds);
        expected["rate"] = json!(m.meter.rate);
        expected["second_sum"] = json!(m.meter.second_sum);
        expected["second_closed"] = json!(m.second_closed == 1);
        expected["published_at"] = json!(m.published_at);
        cases.push(case(
            "opening",
            json!({
                "rate_window":window, "strike_mul_ppm":PPM, "flat_seconds":seconds,
                "initial_price":10000, "ticks":ticks, "buy_at":buy_at, "publication_offset":publication_offset
            }),
            expected,
        ));
    }
}

#[test]
fn market_vectors() {
    let mut cases = Vec::new();
    quotes(&mut cases);
    payoffs(&mut cases);
    settlements(&mut cases);
    openings(&mut cases);
    assert!(cases.len() >= 60);
    let mut vectors = Value::Array(cases);
    decimal_strings(&mut vectors);
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/market.json");
    let rendered = serde_json::to_string_pretty(&vectors).unwrap() + "\n";
    if env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, &rendered).unwrap();
    }
    let stored = fs::read_to_string(path)
        .expect("Run UPDATE_VECTORS=1 cargo test -p volgarden-domain --test vectors");
    assert!(
        stored == rendered,
        "market.json differs from the computed vectors"
    );
}
