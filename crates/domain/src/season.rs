use crate::{MarketError::*, *};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BellAction {
    RequestRandomness,
    Voided,
}

impl MarketState {
    /// A retry changes only the retry clock. Any outstanding callback for
    /// this season can still win until settlement or a successful void.
    pub fn request_bell(&mut self, now: i64) -> MarketResult<BellAction> {
        let now = now.max(self.last_at);
        match self.phase()? {
            Phase::Idle => return Err(NoSeason),
            Phase::Live => {
                if elapsed(now, self.opened_at) < SEASON_SECONDS {
                    return Err(BellTooEarly);
                }
                if self.covered_seconds < MIN_COVERED_SECONDS {
                    self.make_void(now)?;
                    return Ok(BellAction::Voided);
                }
                self.finish_checkpoints()?;
                self.phase = Phase::Drawing as u8;
                self.first_bell_at = now;
            }
            Phase::Drawing => {
                if elapsed(now, self.first_bell_at) >= BELL_TIMEOUT {
                    return Err(BellExpired);
                }
                if elapsed(now, self.bell_requested_at) < BELL_RETRY {
                    return Err(RetryTooEarly);
                }
            }
        }
        self.bell_requested_at = now;
        self.last_at = now;
        Ok(BellAction::RequestRandomness)
    }

    pub fn ring(&mut self, season_id: u64, randomness: [u8; 32]) -> MarketResult<SeasonResult> {
        if self.phase()? != Phase::Drawing {
            return Err(NotDrawing);
        }
        if self.season_id != season_id {
            return Err(WrongSeason);
        }
        let mut bytes = [0; 8];
        bytes.copy_from_slice(&randomness[..8]);
        let bell = TRADE_SECONDS + u64::from_le_bytes(bytes) % (SEASON_SECONDS - TRADE_SECONDS);
        let v = self.checkpoints[bell as usize].sum_sq / (bell + 1);
        let (storm_ppm, _) = payout_ppm(v, self.k)?;
        self.settle(bell as u8, v, storm_ppm, false)
    }

    pub fn void_expired(&mut self, now: i64) -> MarketResult<SeasonResult> {
        let now = now.max(self.last_at);
        if self.phase()? != Phase::Drawing {
            return Err(NotDrawing);
        }
        if elapsed(now, self.first_bell_at) < BELL_TIMEOUT {
            return Err(BellNotExpired);
        }
        self.make_void(now)
    }

    fn make_void(&mut self, now: i64) -> MarketResult<SeasonResult> {
        let result = self.settle(0, 0, PPM / 2, true)?;
        self.last_at = now;
        Ok(result)
    }

    fn settle(
        &mut self,
        bell: u8,
        v: u64,
        storm_ppm: u64,
        void: bool,
    ) -> MarketResult<SeasonResult> {
        let index = slot(self.season_id);
        if self.results[index].open_positions != 0 || self.results[index].escrow != 0 {
            return Err(SlotOccupied);
        }
        let pool = payout(self.storm_reserve, self.calm_reserve, storm_ppm)?;
        let mut escrow = self.collateral.checked_sub(pool).ok_or(InvalidReserves)?;
        let mut treasury = add(self.treasury, pool)?;
        if self.open_positions == 0 {
            treasury = add(treasury, escrow)?;
            escrow = 0;
        }
        let result = SeasonResult {
            season_id: self.season_id,
            escrow,
            storm_ppm,
            v,
            k: self.k,
            open_positions: self.open_positions,
            bell,
            void: u8::from(void),
            padding: [0; 2],
        };
        self.finish_checkpoints()?;
        self.treasury = treasury;
        self.results[index] = result;
        self.storm_reserve = 0;
        self.calm_reserve = 0;
        self.collateral = 0;
        self.open_positions = 0;
        self.phase = Phase::Idle as u8;
        Ok(result)
    }

    pub fn harvest(&mut self, player: &mut PlayerState) -> MarketResult<u64> {
        let mut next = *player;
        let mut treasury = self.treasury;
        let (result, amount) = self.plan_harvest(&mut next, &mut treasury)?;
        self.results[slot(result.season_id)] = result;
        self.treasury = treasury;
        *player = next;
        Ok(amount)
    }

    /// Only changes local copies. Buy can stage the same harvest before
    /// checking ring capacity, seed, balance and minimum output.
    pub(crate) fn plan_harvest(
        &self,
        next: &mut PlayerState,
        treasury: &mut u64,
    ) -> MarketResult<(SeasonResult, u64)> {
        if !next.has_position() {
            return Err(NoPosition);
        }
        let phase = self.phase()?;
        if next.season_id == self.season_id && phase != Phase::Idle {
            return Err(SeasonActive);
        }
        let mut result = self.results[slot(next.season_id)];
        if next.season_id == 0 || result.season_id != next.season_id {
            return Err(ResultMissing);
        }
        result.is_void()?;
        let amount = payout(next.storm, next.calm, result.storm_ppm)?;
        result.escrow = result
            .escrow
            .checked_sub(amount)
            .ok_or(InsufficientEscrow)?;
        result.open_positions = result
            .open_positions
            .checked_sub(1)
            .ok_or(InvalidPositionCount)?;
        if result.open_positions == 0 {
            *treasury = add(*treasury, result.escrow)?;
            result.escrow = 0;
        }
        next.balance = add(next.balance, amount)?;
        next.proceeds = add(next.proceeds, amount)?;
        next.storm = 0;
        next.calm = 0;
        next.close()?;
        Ok((result, amount))
    }
}
