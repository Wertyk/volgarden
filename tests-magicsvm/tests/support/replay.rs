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
    const PPM: u128 = 1_000_000;
    let events = events(logs);
    assert_eq!(events[0].0, "SeasonOpened");
    let open = View("SeasonOpened", &events[0].1);
    let k = (u128::from(open.n("rate")) * u128::from(open.n("strike_mul_ppm")) / PPM)
        .clamp(1_000_000, 4_000_000_000_000_000);
    assert_eq!(open.n("k") as u128, k);
    let fee = |gross: u128| (gross * open.n("fee_ppm") as u128).div_ceil(PPM);
    let mut prev = open.n("previous_price");
    let mut collateral = open.n("seed") as u128;
    let mut reserves = [collateral; 2];
    let mut positions = BTreeMap::<&[u8], [u128; 2]>::new();
    let mut checkpoints = [None; 120];
    let (mut sum, mut samples, mut trades, mut requested, mut settled, mut harvested) =
        (0, 0, 0, 0, 0, 0);
    let mut payout_rates = [0u128; 2];
    let mut escrow = 0;
    for (name, data) in &events[1..] {
        let e = View(name, data);
        assert_eq!(e.bytes("market"), open.bytes("market"));
        assert_eq!(e.n("season_id"), open.n("season_id"));
        match *name {
            "Ticked" => {
                let price = e.n("price");
                let second = e.n("second");
                samples += 1;
                assert_eq!(e.n("sample"), samples);
                let observed = i128::from(open.n("opened_at") as i64) + i128::from(second);
                let age = observed - i128::from(e.n("publish_time") as i64);
                assert!((-2..=5).contains(&age), "invalid price age {age}");
                sum += ((price.abs_diff(prev) * 1_000_000_000 / prev).min(20_000_000)).pow(2);
                assert_eq!(e.n("sum_sq"), sum);
                checkpoints[second as usize] = Some(sum);
                prev = price;
            }
            "Traded" => {
                trades += 1;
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
                assert_eq!(
                    reserves,
                    [e.n("storm_reserve") as u128, e.n("calm_reserve") as u128]
                );
            }
            "BellRequested" => {
                requested += 1;
                assert_eq!(e.n("attempt"), requested);
            }
            "SeasonSettled" => {
                settled += 1;
                assert!(checkpoints.iter().flatten().count() >= 100);
                let bell =
                    90 + u64::from_le_bytes(e.bytes("randomness")[..8].try_into().unwrap()) % 30;
                let v = checkpoints[..=bell as usize]
                    .iter()
                    .rev()
                    .flatten()
                    .next()
                    .unwrap()
                    / (bell + 1);
                let sq = u128::from(v).pow(2);
                let storm = sq * PPM / (sq + k * k);
                payout_rates = [storm, PPM - storm];
                let pool = (reserves[0] * storm + reserves[1] * (PPM - storm)) / PPM;
                assert_eq!(
                    (e.n("bell"), e.n("v"), e.n("k"), e.n("void")),
                    (bell, v, k as u64, 0)
                );
                assert_eq!(e.n("storm_ppm") as u128, storm);
                assert_eq!(e.n("pool") as u128, pool);
                escrow = collateral - pool;
                assert_eq!(e.n("escrow") as u128, escrow);
                assert_eq!(e.n("open_positions") as usize, positions.len());
            }
            "Harvested" => {
                harvested += 1;
                let [s, c] = positions.remove(e.bytes("owner")).unwrap();
                assert_eq!((s, c), (e.n("storm") as u128, e.n("calm") as u128));
                let payout = (s * payout_rates[0] + c * payout_rates[1]) / PPM;
                assert_eq!(e.n("payout") as u128, payout);
                escrow = escrow.checked_sub(payout).unwrap();
            }
            other => panic!("unexpected {other}"),
        }
    }
    // Two samples per covered second, including one published two seconds ahead.
    assert_eq!(samples, 2 * (120 - 11));
    assert_eq!((trades, requested, settled, harvested), (3, 1, 1, 2));
    assert!(positions.is_empty());
    assert!(escrow <= harvested as u128);
}
