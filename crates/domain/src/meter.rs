use crate::{MarketError::*, *};

impl Meter {
    fn sample(&mut self, now: i64, price: i64, window: u32) -> MarketResult<u64> {
        let mut square = 0;
        if self.samples != 0 {
            if self.prev_price <= 0 {
                return Err(NoPrice);
            }
            if self.prev_price != price {
                self.price_changes = add(self.price_changes, 1)?;
                // Squaring removes the sign. Truncate the magnitude toward zero.
                let difference = u128::from(price.abs_diff(self.prev_price));
                let magnitude = difference * u128::from(RETURN_SCALE) / self.prev_price as u128;
                square = magnitude.min(u128::from(RETURN_CAP)).pow(2) as u64;
            }
            let gap = elapsed(now, self.last_tick_at);
            if gap == 0 {
                self.second_sum = add(self.second_sum, square)?;
            } else {
                // Close the observed second first. Imputed seconds affect
                // the background mean but cannot complete warm-up.
                self.smooth(self.second_sum, window);
                self.measured_seconds = self.measured_seconds.saturating_add(1);
                let per_second = square / gap;
                for _ in 0..(gap - 1).min(u64::from(window)) {
                    self.smooth(per_second, window);
                }
                self.second_sum = per_second;
            }
        }
        self.prev_price = price;
        self.last_tick_at = now;
        self.samples = add(self.samples, 1)?;
        // The season sees the entire move, even across a gap.
        Ok(square)
    }

    fn smooth(&mut self, sample: u64, window: u32) {
        // Divide the magnitude to truncate toward zero without a signed
        // 128-bit division for every skipped second. A step never overshoots.
        self.n = self.n.saturating_add(1).min(window);
        let step = self.rate.abs_diff(sample) / u64::from(self.n);
        if sample < self.rate {
            self.rate -= step;
        } else {
            self.rate += step;
        }
    }
}

impl MarketState {
    pub fn record_stale_tick(&mut self) -> MarketResult<()> {
        self.meter.stale_ticks = add(self.meter.stale_ticks, 1)?;
        Ok(())
    }

    pub fn record_tick(&mut self, now: i64, price: i64) -> MarketResult<()> {
        if price <= 0 {
            return self.record_stale_tick();
        }
        let now = now.max(self.last_at);
        let mut meter = self.meter;
        let square = meter.sample(now, price, self.config.checked()?.rate_window)?;
        if self.phase()? == Phase::Live {
            let second = elapsed(now, self.opened_at);
            if second < SEASON_SECONDS {
                let sum_sq = add(self.sum_sq, square)?;
                let covered = if second >= u64::from(self.filled) {
                    self.covered_seconds.checked_add(1).ok_or(Overflow)?
                } else {
                    self.covered_seconds
                };
                self.fill_until(second as usize)?;
                self.checkpoints[second as usize] = Checkpoint { price, sum_sq };
                self.filled = second as u8 + 1;
                self.covered_seconds = covered;
                self.sum_sq = sum_sq;
            } else {
                self.finish_checkpoints()?;
            }
        }
        self.last_at = now;
        self.meter = meter;
        Ok(())
    }

    fn fill_until(&mut self, end: usize) -> MarketResult<()> {
        let start = usize::from(self.filled);
        if start > self.checkpoints.len() {
            return Err(InvalidCheckpoint);
        }
        if start < end {
            // At open, slot zero holds the last idle price with zero sum.
            let previous = self.checkpoints[start.saturating_sub(1)];
            self.checkpoints[start..end].fill(previous);
        }
        Ok(())
    }

    pub(crate) fn finish_checkpoints(&mut self) -> MarketResult<()> {
        self.fill_until(self.checkpoints.len())?;
        self.filled = SEASON_SECONDS as u8;
        Ok(())
    }
}
