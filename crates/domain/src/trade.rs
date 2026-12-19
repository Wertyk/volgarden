use crate::{math, MarketError::*, *};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Quote {
    pub k: u64,
    /// Background rate used for the opening strike, or current rate while live.
    pub rate: u64,
    /// Shares on a buy, net DEW on a sale.
    pub out: u64,
    pub fee: u64,
    /// Some(0) is a real harvest, even when the position paid nothing.
    pub harvested: Option<u64>,
}

// Stage only the fields affected by a trade. Never copy a market account
// on the program stack, even for an opening buy with an automatic harvest.
struct Trade {
    player: PlayerState,
    treasury: u64,
    season_id: u64,
    opening_meter: Option<Meter>,
    storm: u64,
    calm: u64,
    collateral: u64,
    positions: u32,
    result: Option<SeasonResult>,
    quote: Quote,
}

impl Trade {
    fn new(market: &MarketState, player: &PlayerState) -> Self {
        Self {
            player: *player,
            treasury: market.treasury,
            season_id: market.season_id,
            opening_meter: None,
            storm: market.storm_reserve,
            calm: market.calm_reserve,
            collateral: market.collateral,
            positions: market.open_positions,
            result: None,
            quote: Quote {
                k: market.k,
                rate: market.meter.rate,
                out: 0,
                fee: 0,
                harvested: None,
            },
        }
    }

    fn open(&mut self, market: &MarketState, now: i64, config: Config) -> MarketResult<()> {
        if market.meter.samples == 0 || market.meter.prev_price <= 0 {
            return Err(NoPrice);
        }
        if !is_fresh(now, market.published_at)
            || !matches!(now.checked_sub(market.meter.last_tick_at), Some(0 | 1))
        {
            return Err(StalePrice);
        }
        let mut meter = market.meter;
        if market.second_closed == 0 && meter.last_tick_at < now {
            meter.close_second(config.rate_window);
            self.opening_meter = Some(meter);
        }
        if meter.measured_seconds < WARMUP_SECONDS {
            return Err(WarmingUp);
        }
        let seed = config.seed_max.min(self.treasury / 10);
        if seed < SEED_MIN {
            return Err(SeedTooSmall);
        }
        self.season_id = add(self.season_id, 1)?;
        let index = slot(self.season_id);
        let previous = match self.result {
            Some(r) if slot(r.season_id) == index => r,
            _ => market.results[index],
        };
        if previous.open_positions != 0 || previous.escrow != 0 {
            return Err(SlotOccupied);
        }
        self.treasury -= seed;
        self.storm = seed;
        self.calm = seed;
        self.collateral = seed;
        self.positions = 0;
        self.quote.rate = meter.rate;
        self.quote.k = math::strike(self.quote.rate, config.strike_mul_ppm);
        Ok(())
    }

    fn reserves(&self, side: Side) -> MarketResult<(u64, u64, u128)> {
        if self.storm == 0
            || self.calm == 0
            || self.storm > self.collateral
            || self.calm > self.collateral
        {
            return Err(InvalidReserves);
        }
        let product = u128::from(self.storm) * u128::from(self.calm);
        Ok(match side {
            Side::Storm => (self.storm, self.calm, product),
            Side::Calm => (self.calm, self.storm, product),
        })
    }

    fn set_reserves(&mut self, side: Side, selected: u64, other: u64) {
        (self.storm, self.calm) = match side {
            Side::Storm => (selected, other),
            Side::Calm => (other, selected),
        };
    }

    fn apply(
        self,
        market: &mut MarketState,
        player: &mut PlayerState,
        now: i64,
        min_out: u64,
    ) -> MarketResult<Quote> {
        if self.quote.out < min_out {
            return Err(Slippage);
        }
        if let Some(result) = self.result {
            market.results[slot(result.season_id)] = result;
        }
        if market.season_id != self.season_id {
            market.phase = Phase::Live as u8;
            market.season_id = self.season_id;
            market.opened_at = now;
            market.bell_requested_at = 0;
            if let Some(meter) = self.opening_meter {
                market.meter = meter;
                market.second_closed = 1;
            }
            market.k = self.quote.k;
            market.sum_sq = 0;
            market.covered_seconds = 0;
            market.filled = 0;
            market.checkpoints.fill(Checkpoint::default());
            market.checkpoints[0].price = market.meter.prev_price;
        }
        market.treasury = self.treasury;
        market.storm_reserve = self.storm;
        market.calm_reserve = self.calm;
        market.collateral = self.collateral;
        market.open_positions = self.positions;
        market.last_at = now;
        *player = self.player;
        Ok(self.quote)
    }
}

impl PlayerState {
    fn shares_mut(&mut self, side: Side) -> &mut u64 {
        match side {
            Side::Storm => &mut self.storm,
            Side::Calm => &mut self.calm,
        }
    }
}

impl MarketState {
    pub fn quote_buy(
        &self,
        player: &PlayerState,
        now: i64,
        side: Side,
        amount: u64,
    ) -> MarketResult<Quote> {
        let now = now.max(self.last_at);
        Ok(self.plan_buy(player, now, side, amount)?.quote)
    }

    pub fn buy(
        &mut self,
        player: &mut PlayerState,
        now: i64,
        side: Side,
        amount: u64,
        min_out: u64,
    ) -> MarketResult<Quote> {
        let now = now.max(self.last_at);
        self.plan_buy(player, now, side, amount)?
            .apply(self, player, now, min_out)
    }

    pub fn quote_sell(
        &self,
        player: &PlayerState,
        now: i64,
        side: Side,
        shares: u64,
    ) -> MarketResult<Quote> {
        let now = now.max(self.last_at);
        Ok(self.plan_sell(player, now, side, shares)?.quote)
    }

    pub fn sell(
        &mut self,
        player: &mut PlayerState,
        now: i64,
        side: Side,
        shares: u64,
        min_out: u64,
    ) -> MarketResult<Quote> {
        let now = now.max(self.last_at);
        self.plan_sell(player, now, side, shares)?
            .apply(self, player, now, min_out)
    }

    fn trading_phase(&self, now: i64, can_open: bool) -> MarketResult<Phase> {
        match self.phase()? {
            Phase::Idle if can_open => Ok(Phase::Idle),
            Phase::Live if elapsed(now, self.opened_at) < TRADE_SECONDS => Ok(Phase::Live),
            _ => Err(TradingClosed),
        }
    }

    fn plan_buy(
        &self,
        player: &PlayerState,
        now: i64,
        side: Side,
        amount: u64,
    ) -> MarketResult<Trade> {
        let phase = self.trading_phase(now, true)?;
        if amount == 0 {
            return Err(ZeroAmount);
        }
        if amount < MIN_TRADE {
            return Err(TradeTooSmall);
        }
        let config = self.config.checked()?;
        let mut trade = Trade::new(self, player);
        if player.has_position() && (phase == Phase::Idle || player.season_id != self.season_id) {
            let (result, amount) = self.plan_harvest(&mut trade.player, &mut trade.treasury)?;
            trade.result = Some(result);
            trade.quote.harvested = Some(amount);
        }
        if phase == Phase::Idle {
            trade.open(self, now, config)?;
        }
        trade.player.balance = trade
            .player
            .balance
            .checked_sub(amount)
            .ok_or(InsufficientBalance)?;
        let (s, c, product) = trade.reserves(side)?;
        let fee = math::fee(amount, config.fee_ppm)?;
        let net = amount - fee;
        trade.collateral = add(trade.collateral, net)?;
        let other = add(c, net)?;
        let selected = narrow(product.div_ceil(u128::from(other)))?;
        let out = add(s, net)?.checked_sub(selected).ok_or(InvalidReserves)?;
        trade.set_reserves(side, selected, other);
        trade.treasury = add(trade.treasury, fee)?;
        if !trade.player.has_position() {
            trade.positions = trade.positions.checked_add(1).ok_or(Overflow)?;
        }
        trade.player.enter(trade.season_id)?;
        trade.player.invested = add(trade.player.invested, amount)?;
        let shares = trade.player.shares_mut(side);
        *shares = add(*shares, out)?;
        trade.quote.fee = fee;
        trade.quote.out = out;
        Ok(trade)
    }

    fn plan_sell(
        &self,
        player: &PlayerState,
        now: i64,
        side: Side,
        shares: u64,
    ) -> MarketResult<Trade> {
        self.trading_phase(now, false)?;
        if shares == 0 {
            return Err(ZeroAmount);
        }
        if !player.has_position() {
            return Err(NoPosition);
        }
        if player.season_id != self.season_id {
            return Err(WrongSeason);
        }
        let mut trade = Trade::new(self, player);
        let held = trade.player.shares_mut(side);
        *held = held.checked_sub(shares).ok_or(InsufficientShares)?;
        let (s, y, product) = trade.reserves(side)?;
        let x = add(s, shares)?;
        if x > trade.collateral {
            return Err(InvalidReserves);
        }
        let gross = math::redeem(x, y, product)?;
        if gross < MIN_TRADE {
            return Err(TradeTooSmall);
        }
        let fee = math::fee(gross, self.config.checked()?.fee_ppm)?;
        let out = gross - fee;
        trade.set_reserves(side, x - gross, y - gross);
        trade.collateral -= gross;
        trade.treasury = add(trade.treasury, fee)?;
        trade.player.balance = add(trade.player.balance, out)?;
        trade.player.proceeds = add(trade.player.proceeds, out)?;
        if !trade.player.has_position() {
            trade.positions = trade.positions.checked_sub(1).ok_or(InvalidPositionCount)?;
            trade.player.close()?;
        }
        trade.quote.fee = fee;
        trade.quote.out = out;
        Ok(trade)
    }
}
