use crate::{MarketError::*, *};

const SCALE: u128 = PPM as u128;

pub(crate) fn strike(rate: u64, multiplier: u64) -> u64 {
    let raw = u128::from(rate) * u128::from(multiplier) / SCALE;
    raw.clamp(STRIKE_MIN.into(), STRIKE_MAX.into()) as u64
}

pub(crate) fn fee(gross: u64, fee_ppm: u32) -> MarketResult<u64> {
    let fee = narrow((u128::from(gross) * u128::from(fee_ppm)).div_ceil(SCALE))?;
    if fee >= gross {
        return Err(FeeConsumesTrade);
    }
    Ok(fee)
}

/// Returns (Storm, Calm) in millionths. Only Storm is rounded down.
pub fn payout_ppm(v: u64, k: u64) -> MarketResult<(u64, u64)> {
    if k == 0 {
        return Err(InvalidStrike);
    }
    let v2 = u128::from(v).pow(2);
    let k2 = u128::from(k).pow(2);
    let storm = match (v2.checked_mul(SCALE), v2.checked_add(k2)) {
        (Some(n), Some(d)) => (n / d) as u64,
        _ => wide_ratio(v2, k2),
    };
    Ok((storm, PPM - storm))
}

// Extremely dense feeds can exceed the design's assumed v <= 4e15.
// Search for the largest q with v² (PPM - q) >= k² q. Compare each
// product as (quotient, remainder) in base PPM so both limbs fit in u128.
fn wide_ratio(v2: u128, k2: u128) -> u64 {
    fn product(value: u128, factor: u128) -> (u128, u128) {
        let low = (value % SCALE) * factor;
        ((value / SCALE) * factor + low / SCALE, low % SCALE)
    }

    largest_valid(PPM, |q| {
        let q = u128::from(q);
        product(v2, SCALE - q) >= product(k2, q)
    })
}

/// Pool and player claims use exactly one floor, after summing both sides.
pub fn payout(storm: u64, calm: u64, storm_ppm: u64) -> MarketResult<u64> {
    let calm_ppm = PPM.checked_sub(storm_ppm).ok_or(InvalidPayout)?;
    let value = u128::from(storm) * u128::from(storm_ppm) + u128::from(calm) * u128::from(calm_ppm);
    narrow(value / SCALE)
}

pub(crate) fn redeem(x: u64, y: u64, product: u128) -> MarketResult<u64> {
    let diff = u128::from(x.abs_diff(y));
    let discriminant = product
        .checked_mul(4)
        .and_then(|four_k| four_k.checked_add(diff * diff));
    if let Some(d) = discriminant {
        let root = d.isqrt();
        let ceiling = root + u128::from(root * root != d);
        let sum = u128::from(x) + u128::from(y);
        return narrow(sum.checked_sub(ceiling).ok_or(InvalidReserves)? / 2);
    }

    // The discriminant may need 130 bits. Solve the equivalent inequality
    // directly in this case. Each reserve product fits in 128 bits.
    Ok(largest_valid(x.min(y), |c| {
        u128::from(x - c) * u128::from(y - c) >= product
    }))
}

// Zero is valid and hi is excluded: a positive strike rules out PPM,
// and a positive reserve product rules out redeeming the smaller reserve.
// Each step halves the interval (rounding up), so 64 steps suffice.
fn largest_valid(mut hi: u64, valid: impl Fn(u64) -> bool) -> u64 {
    let mut lo = 0u64;
    for _ in 0..u64::BITS {
        let mid = lo.midpoint(hi);
        if mid == lo {
            break;
        }
        if valid(mid) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    lo
}
