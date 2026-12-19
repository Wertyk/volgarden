// The verifier consumes only the IDL and successful transaction logs.
use super::layout::{View, IDL};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::BTreeMap;

pub fn events(logs: &[String]) -> Vec<(&'static str, Vec<u8>)> {
    logs.iter()
        .filter_map(|s| s.strip_prefix("Program data: "))
        .filter_map(|s| {
            let data = STANDARD.decode(s).unwrap();
            let event = IDL["events"].as_array().unwrap().iter().find(|e| {
                data.starts_with(
                    &serde_json::from_value::<Vec<u8>>(e["discriminator"].clone()).unwrap(),
                )
            })?;
            Some((event["name"].as_str().unwrap(), data[8..].to_vec()))
        })
        .collect()
}

pub fn verify(logs: &[String]) {
    let events = events(logs);
    let mut seasons = BTreeMap::<u64, Vec<View>>::new();
    let mut last_at = i64::MIN;
    let mut active = None;
    for (name, data) in &events {
        let e = View(name, data);
        let at = e.n("at") as i64;
        assert!(at >= last_at, "time regressed on {name}");
        last_at = at;
        let id = e.n("season_id");
        if *name == "SeasonOpened" {
            assert!(active.replace(id).is_none());
            assert!(!seasons.contains_key(&id));
        } else if *name != "Harvested" {
            assert_eq!(active, Some(id));
        }
        if *name == "SeasonSettled" {
            active = None;
        }
        // A buy can emit a harvest for an earlier season, then open a new one.
        seasons.entry(id).or_default().push(e);
    }
    assert!(!seasons.is_empty());
    assert!(active.is_none());
    for season in seasons.values() {
        verify_season(season);
    }
}

fn fresh(at: i64, published: i64) {
    let age = i128::from(at) - i128::from(published);
    assert!((-2..=5).contains(&age), "invalid price age {age}");
}

fn verify_season(events: &[View]) {
    const PPM: u128 = 1_000_000;
    let open = events[0];
    assert_eq!(open.0, "SeasonOpened");
    let opened = open.n("opened_at") as i64;
    assert_eq!(opened, open.n("at") as i64);
    let tick = open.n("last_tick_at") as i64;
    assert!(matches!(opened.checked_sub(tick), Some(0 | 1)));
    fresh(tick, open.n("published_at") as i64);
    fresh(opened, open.n("published_at") as i64);
    assert!(open.n("measured_seconds") >= 300);
    assert!((1..=1800).contains(&open.n("rate_window")));
    assert!(open.n("previous_price") as i64 > 0);
    let k = (u128::from(open.n("rate")) * u128::from(open.n("strike_mul_ppm")) / PPM)
        .clamp(1_000_000, 4_000_000_000_000_000);
    assert_eq!(open.n("k") as u128, k);
    let fee = |gross: u128| (gross * open.n("fee_ppm") as u128).div_ceil(PPM);
    let mut prev = open.n("previous_price");
    let mut collateral = open.n("seed") as u128;
    let mut reserves = [collateral; 2];
    let mut positions = BTreeMap::<&[u8], [u128; 2]>::new();
    let mut checkpoints = [None; 120];
    let (mut sum, mut samples, mut requested, mut harvested) = (0u128, 0, 0, 0u128);
    let mut last_request = None;
    let mut payout_rates = None;
    let mut escrow = 0;
    for &e in &events[1..] {
        let at = e.n("at") as i64;
        let elapsed = at.abs_diff(opened);
        assert_eq!(payout_rates.is_some(), e.0 == "Harvested");
        assert_eq!(e.bytes("market"), open.bytes("market"));
        assert_eq!(e.n("season_id"), open.n("season_id"));
        match e.0 {
            "Ticked" => {
                let price = e.n("price");
                let second = e.n("second");
                samples += 1;
                assert_eq!(e.n("sample"), samples);
                assert!(price as i64 > 0 && second < 120);
                assert_eq!(elapsed, second);
                fresh(at, e.n("publish_time") as i64);
                let scaled = u128::from(price.abs_diff(prev)) * 1_000_000_000 / u128::from(prev);
                sum += scaled.min(20_000_000).pow(2);
                assert_eq!(u128::from(e.n("sum_sq")), sum);
                checkpoints[second as usize] = Some(sum);
                prev = price;
            }
            "Traded" => {
                assert!(elapsed < 90);
                let side = e.n("side") as usize;
                let (x, y) = (reserves[side], reserves[1 - side]);
                let shares = e.n("shares") as u128;
                let amount = e.n("amount") as u128;
                let position = positions.entry(e.bytes("owner")).or_default();
                if e.n("buy") == 1 {
                    assert_eq!(e.n("fee") as u128, fee(amount));
                    let net = amount - fee(amount);
                    let selected = (x * y).div_ceil(y + net);
                    assert_eq!(shares, x + net - selected);
                    position[side] += shares;
                    collateral += net;
                    reserves[side] = selected;
                    reserves[1 - side] = y + net;
                } else {
                    // Find the greatest gross redemption preserving the product.
                    let (mut lo, mut hi) = (0, y);
                    while lo + 1 < hi {
                        let mid = (lo + hi) / 2;
                        if mid <= x + shares && (x + shares - mid) * (y - mid) >= x * y {
                            lo = mid
                        } else {
                            hi = mid
                        }
                    }
                    assert_eq!(amount, lo - fee(lo));
                    assert_eq!(e.n("fee") as u128, fee(lo));
                    collateral -= lo;
                    position[side] -= shares;
                    reserves[side] = x + shares - lo;
                    reserves[1 - side] = y - lo;
                }
                if *position == [0, 0] {
                    positions.remove(e.bytes("owner"));
                }
                assert_eq!(
                    reserves,
                    [e.n("storm_reserve") as u128, e.n("calm_reserve") as u128]
                );
            }
            "BellRequested" => {
                assert!((120..720).contains(&elapsed));
                assert!(checkpoints.iter().flatten().count() >= 100);
                if let Some(previous) = last_request.replace(elapsed) {
                    assert!(elapsed - previous >= 15);
                }
                requested += 1;
                assert_eq!(e.n("attempt"), requested);
            }
            "SeasonSettled" => {
                assert!(elapsed >= 120);
                let covered = checkpoints.iter().flatten().count() as u64;
                assert_eq!(e.n("covered_seconds"), covered);
                assert_eq!(e.n("samples"), samples);
                let reason = if elapsed >= 720 {
                    2
                } else if covered < 100 {
                    1
                } else {
                    0
                };
                assert_eq!(e.n("void_reason"), reason);
                let (bell, v, storm) = if reason != 0 {
                    assert_eq!(e.bytes("randomness"), &[0; 32]);
                    (0, 0, PPM / 2)
                } else {
                    assert!(requested > 0);
                    let bell = 90
                        + u64::from_le_bytes(e.bytes("randomness")[..8].try_into().unwrap()) % 30;
                    let v = checkpoints[..=bell as usize]
                        .iter()
                        .rev()
                        .flatten()
                        .next()
                        .unwrap()
                        / u128::from(bell + 1);
                    let sq = v.pow(2);
                    (bell, v, sq * PPM / (sq + k * k))
                };
                payout_rates = Some([storm, PPM - storm]);
                let pool = (reserves[0] * storm + reserves[1] * (PPM - storm)) / PPM;
                assert_eq!(
                    (e.n("bell"), e.n("v"), e.n("k"), e.n("void")),
                    (
                        bell,
                        u64::try_from(v).unwrap(),
                        k as u64,
                        u64::from(reason != 0)
                    )
                );
                assert_eq!(e.n("storm_ppm") as u128, storm);
                assert_eq!(e.n("pool") as u128, pool);
                escrow = collateral - pool;
                assert_eq!(e.n("escrow") as u128, escrow);
                assert_eq!(e.n("open_positions") as usize, positions.len());
            }
            "Harvested" => {
                harvested += 1;
                let payout_rates = payout_rates.unwrap();
                let [s, c] = positions.remove(e.bytes("owner")).unwrap();
                assert_eq!((s, c), (e.n("storm") as u128, e.n("calm") as u128));
                let payout = (s * payout_rates[0] + c * payout_rates[1]) / PPM;
                assert_eq!(e.n("payout") as u128, payout);
                escrow = escrow.checked_sub(payout).unwrap();
            }
            other => panic!("unexpected {other}"),
        }
    }
    assert!(payout_rates.is_some());
    assert!(positions.is_empty());
    assert!(escrow <= harvested);
}

pub fn reject_change(logs: &[String], name: &'static str, field: &str, value: i64) {
    let mut logs = logs.to_vec();
    let discriminator = serde_json::from_value::<Vec<u8>>(
        super::layout::definition("events", name)["discriminator"].clone(),
    )
    .unwrap();
    for line in &mut logs {
        let Some(encoded) = line.strip_prefix("Program data: ") else {
            continue;
        };
        let mut bytes = STANDARD.decode(encoded).unwrap();
        if bytes.starts_with(&discriminator) {
            let range = View(name, &bytes[8..]).range(field);
            bytes[8..][range].copy_from_slice(&value.to_le_bytes());
            *line = format!("Program data: {}", STANDARD.encode(bytes));
            assert!(
                std::panic::catch_unwind(|| verify(&logs)).is_err(),
                "accepted invalid {name}.{field}"
            );
            return;
        }
    }
    panic!("missing {name}");
}
