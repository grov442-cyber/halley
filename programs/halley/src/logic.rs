//! Pure rules of the Halley guard: no accounts, no CPI, so every rule is unit-tested on the host.
//!
//! The Pyth `PriceUpdateV2` reader follows the layout used by Strike (MIT, Vladimir Radev,
//! github.com/VladimirRadev/solana-perps-2026); see THIRD_PARTY_NOTICES.md.

/// Anchor discriminator of the Pyth receiver's `PriceUpdateV2` account.
pub const PRICE_UPDATE_V2_DISC: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];

pub const DIR_BELOW: u8 = 0;
pub const DIR_ABOVE: u8 = 1;

pub const OUTCOME_OPEN: u8 = 0;
pub const OUTCOME_YES: u8 = 1;
pub const OUTCOME_NO: u8 = 2;

/// pm-AMM accepts market durations between 5 minutes and 30 days.
pub const MIN_DURATION_SECS: i64 = 5 * 60;
pub const MAX_DURATION_SECS: i64 = 30 * 86_400;

/// A price must sit at least this far (in bps of the barrier) from the barrier when a market opens,
/// so a market can never be listed already touched or a hair away from it.
pub const MIN_OPEN_DISTANCE_BPS: u64 = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuleError {
    BadPriceAccount,
    NotFullyVerified,
    WrongFeed,
    WrongExponent,
    NonPositivePrice,
    ConfidenceTooWide,
    StalePrice,
    OutsideWindow,
    NotCrossed,
    AlreadyCrossed,
    TooCloseToBarrier,
    BadDirection,
    BadDuration,
    BadBarrier,
    TooEarly,
    AlreadySettled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PythPrice {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub expo: i32,
    pub publish_time: i64,
}

/// Reads a `PriceUpdateV2`. Layout: disc(8) write_authority(32) verification_level
/// (Partial{u8} = tag 0 + 1 byte, Full = tag 1) then the price message:
/// feed_id(32) price(i64) conf(u64) exponent(i32) publish_time(i64) ...
/// Only fully verified updates are accepted.
pub fn parse_price_update(data: &[u8]) -> Result<PythPrice, RuleError> {
    if data.len() < 8 + 32 + 1 || data[..8] != PRICE_UPDATE_V2_DISC {
        return Err(RuleError::BadPriceAccount);
    }
    let mut o = 8 + 32;
    match data[o] {
        1 => o += 1,
        0 => return Err(RuleError::NotFullyVerified),
        _ => return Err(RuleError::BadPriceAccount),
    }
    if data.len() < o + 32 + 8 + 8 + 4 + 8 {
        return Err(RuleError::BadPriceAccount);
    }
    let mut feed_id = [0u8; 32];
    feed_id.copy_from_slice(&data[o..o + 32]);
    o += 32;
    let price = i64::from_le_bytes(data[o..o + 8].try_into().unwrap());
    let conf = u64::from_le_bytes(data[o + 8..o + 16].try_into().unwrap());
    let expo = i32::from_le_bytes(data[o + 16..o + 20].try_into().unwrap());
    let publish_time = i64::from_le_bytes(data[o + 20..o + 28].try_into().unwrap());
    Ok(PythPrice { feed_id, price, conf, expo, publish_time })
}

/// Feed, sign and confidence checks shared by every rule.
pub fn check_price(p: &PythPrice, feed_id: &[u8; 32], max_conf_bps: u16) -> Result<(), RuleError> {
    if &p.feed_id != feed_id {
        return Err(RuleError::WrongFeed);
    }
    if p.price <= 0 {
        return Err(RuleError::NonPositivePrice);
    }
    // conf / price <= max_conf_bps / 10_000, in u128 so it cannot overflow.
    if (p.conf as u128) * 10_000 > (p.price as u128) * (max_conf_bps as u128) {
        return Err(RuleError::ConfidenceTooWide);
    }
    Ok(())
}

/// True when `price` is at or through the barrier in the market's direction.
pub fn crossed(dir: u8, price: i64, barrier: i64) -> bool {
    if dir == DIR_BELOW { price <= barrier } else { price >= barrier }
}

/// Checks the inputs of a new touch market against a fresh price.
pub fn check_open(
    p: &PythPrice,
    now: i64,
    max_age_secs: u32,
    dir: u8,
    barrier: i64,
    end_ts: i64,
) -> Result<(), RuleError> {
    if dir != DIR_BELOW && dir != DIR_ABOVE {
        return Err(RuleError::BadDirection);
    }
    if barrier <= 0 {
        return Err(RuleError::BadBarrier);
    }
    let d = end_ts - now;
    if d < MIN_DURATION_SECS || d > MAX_DURATION_SECS {
        return Err(RuleError::BadDuration);
    }
    if now - p.publish_time > max_age_secs as i64 || p.publish_time > now + 60 {
        return Err(RuleError::StalePrice);
    }
    if crossed(dir, p.price, barrier) {
        return Err(RuleError::AlreadyCrossed);
    }
    let gap = (p.price as i128 - barrier as i128).unsigned_abs();
    if gap * 10_000 < (barrier as u128) * (MIN_OPEN_DISTANCE_BPS as u128) {
        return Err(RuleError::TooCloseToBarrier);
    }
    Ok(())
}

/// A touch is a fully verified price inside [start, end] that is at or through the barrier.
pub fn check_touch(p: &PythPrice, expo: i32, dir: u8, barrier: i64, start_ts: i64, end_ts: i64) -> Result<(), RuleError> {
    if p.expo != expo {
        return Err(RuleError::WrongExponent);
    }
    if p.publish_time < start_ts || p.publish_time > end_ts {
        return Err(RuleError::OutsideWindow);
    }
    if !crossed(dir, p.price, barrier) {
        return Err(RuleError::NotCrossed);
    }
    Ok(())
}

/// Outcome of a market at `now`. YES once a touch is on record (after expiry, because the pm-AMM only
/// resolves expired markets). NO only after the grace window, so anyone has time to bring a touch.
pub fn settle(touched: bool, outcome: u8, now: i64, end_ts: i64, grace_secs: i64) -> Result<u8, RuleError> {
    if outcome != OUTCOME_OPEN {
        return Err(RuleError::AlreadySettled);
    }
    if now < end_ts {
        return Err(RuleError::TooEarly);
    }
    if touched {
        return Ok(OUTCOME_YES);
    }
    if now < end_ts + grace_secs {
        return Err(RuleError::TooEarly);
    }
    Ok(OUTCOME_NO)
}

/// A seal commits a batch of odds before the outcome: the index must follow the last one and the root
/// must not be empty.
pub fn check_seal(index: u64, next: u64, root: &[u8; 32], count: u32) -> Result<(), RuleError> {
    if index != next || count == 0 || root.iter().all(|b| *b == 0) {
        return Err(RuleError::BadPriceAccount);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FEED: [u8; 32] = [7u8; 32];

    fn update(level: &[u8], feed: [u8; 32], price: i64, conf: u64, expo: i32, t: i64) -> Vec<u8> {
        let mut d = PRICE_UPDATE_V2_DISC.to_vec();
        d.extend_from_slice(&[9u8; 32]);
        d.extend_from_slice(level);
        d.extend_from_slice(&feed);
        d.extend_from_slice(&price.to_le_bytes());
        d.extend_from_slice(&conf.to_le_bytes());
        d.extend_from_slice(&expo.to_le_bytes());
        d.extend_from_slice(&t.to_le_bytes());
        d.extend_from_slice(&(t - 1).to_le_bytes());
        d.extend_from_slice(&price.to_le_bytes());
        d.extend_from_slice(&conf.to_le_bytes());
        d.extend_from_slice(&123u64.to_le_bytes());
        d
    }
    fn px(price: i64, t: i64) -> PythPrice {
        PythPrice { feed_id: FEED, price, conf: 1000, expo: -8, publish_time: t }
    }

    #[test]
    fn parses_full_update() {
        let p = parse_price_update(&update(&[1], FEED, 6_000_000_000, 2_000_000, -8, 100)).unwrap();
        assert_eq!(p, PythPrice { feed_id: FEED, price: 6_000_000_000, conf: 2_000_000, expo: -8, publish_time: 100 });
    }
    #[test]
    fn refuses_partial_update() {
        assert_eq!(parse_price_update(&update(&[0, 3], FEED, 1, 0, -8, 1)), Err(RuleError::NotFullyVerified));
    }
    #[test]
    fn refuses_wrong_discriminator() {
        let mut d = update(&[1], FEED, 1, 0, -8, 1);
        d[0] ^= 1;
        assert_eq!(parse_price_update(&d), Err(RuleError::BadPriceAccount));
    }
    #[test]
    fn refuses_short_account() {
        let d = update(&[1], FEED, 1, 0, -8, 1);
        assert_eq!(parse_price_update(&d[..60]), Err(RuleError::BadPriceAccount));
        assert_eq!(parse_price_update(&d[..8]), Err(RuleError::BadPriceAccount));
    }
    #[test]
    fn refuses_unknown_level() {
        assert_eq!(parse_price_update(&update(&[5], FEED, 1, 0, -8, 1)), Err(RuleError::BadPriceAccount));
    }
    #[test]
    fn checks_feed() {
        let mut p = px(100, 1);
        p.feed_id = [1; 32];
        assert_eq!(check_price(&p, &FEED, 100), Err(RuleError::WrongFeed));
    }
    #[test]
    fn checks_sign() {
        assert_eq!(check_price(&px(0, 1), &FEED, 100), Err(RuleError::NonPositivePrice));
        assert_eq!(check_price(&px(-5, 1), &FEED, 100), Err(RuleError::NonPositivePrice));
    }
    #[test]
    fn checks_confidence() {
        let mut p = px(10_000, 1);
        p.conf = 100; // 1%
        assert_eq!(check_price(&p, &FEED, 100), Ok(()));
        p.conf = 101;
        assert_eq!(check_price(&p, &FEED, 100), Err(RuleError::ConfidenceTooWide));
    }
    #[test]
    fn confidence_cannot_overflow() {
        let mut p = px(i64::MAX, 1);
        p.conf = u64::MAX;
        assert_eq!(check_price(&p, &FEED, 10_000), Err(RuleError::ConfidenceTooWide));
    }
    #[test]
    fn crossing_is_inclusive() {
        assert!(crossed(DIR_BELOW, 100, 100));
        assert!(crossed(DIR_BELOW, 99, 100));
        assert!(!crossed(DIR_BELOW, 101, 100));
        assert!(crossed(DIR_ABOVE, 100, 100));
        assert!(crossed(DIR_ABOVE, 101, 100));
        assert!(!crossed(DIR_ABOVE, 99, 100));
    }
    #[test]
    fn opens_a_fair_market() {
        assert_eq!(check_open(&px(6_000, 1_000), 1_010, 60, DIR_BELOW, 5_000, 1_010 + 86_400), Ok(()));
        assert_eq!(check_open(&px(6_000, 1_000), 1_010, 60, DIR_ABOVE, 7_000, 1_010 + 3_600), Ok(()));
    }
    #[test]
    fn will_not_open_already_touched() {
        assert_eq!(check_open(&px(4_900, 1_000), 1_000, 60, DIR_BELOW, 5_000, 90_000), Err(RuleError::AlreadyCrossed));
        assert_eq!(check_open(&px(7_100, 1_000), 1_000, 60, DIR_ABOVE, 7_000, 90_000), Err(RuleError::AlreadyCrossed));
    }
    #[test]
    fn will_not_open_on_the_line() {
        assert_eq!(check_open(&px(100_050, 1_000), 1_000, 60, DIR_BELOW, 100_000, 90_000), Err(RuleError::TooCloseToBarrier));
    }
    #[test]
    fn will_not_open_on_stale_price() {
        assert_eq!(check_open(&px(6_000, 1_000), 1_061, 60, DIR_BELOW, 5_000, 90_000), Err(RuleError::StalePrice));
        assert_eq!(check_open(&px(6_000, 2_000), 1_000, 60, DIR_BELOW, 5_000, 90_000), Err(RuleError::StalePrice));
    }
    #[test]
    fn checks_duration() {
        assert_eq!(check_open(&px(6_000, 1_000), 1_000, 60, DIR_BELOW, 5_000, 1_000 + 299), Err(RuleError::BadDuration));
        assert_eq!(check_open(&px(6_000, 1_000), 1_000, 60, DIR_BELOW, 5_000, 1_000 + 31 * 86_400), Err(RuleError::BadDuration));
    }
    #[test]
    fn checks_direction_and_barrier() {
        assert_eq!(check_open(&px(6_000, 1_000), 1_000, 60, 2, 5_000, 90_000), Err(RuleError::BadDirection));
        assert_eq!(check_open(&px(6_000, 1_000), 1_000, 60, DIR_BELOW, 0, 90_000), Err(RuleError::BadBarrier));
    }
    #[test]
    fn records_a_touch_in_window() {
        assert_eq!(check_touch(&px(4_999, 500), -8, DIR_BELOW, 5_000, 100, 1_000), Ok(()));
        assert_eq!(check_touch(&px(7_000, 1_000), -8, DIR_ABOVE, 7_000, 100, 1_000), Ok(()));
    }
    #[test]
    fn touch_must_be_inside_window() {
        assert_eq!(check_touch(&px(4_000, 99), -8, DIR_BELOW, 5_000, 100, 1_000), Err(RuleError::OutsideWindow));
        assert_eq!(check_touch(&px(4_000, 1_001), -8, DIR_BELOW, 5_000, 100, 1_000), Err(RuleError::OutsideWindow));
    }
    #[test]
    fn touch_must_cross() {
        assert_eq!(check_touch(&px(5_001, 500), -8, DIR_BELOW, 5_000, 100, 1_000), Err(RuleError::NotCrossed));
    }
    #[test]
    fn touch_must_use_market_exponent() {
        let mut p = px(4_000, 500);
        p.expo = -6;
        assert_eq!(check_touch(&p, -8, DIR_BELOW, 5_000, 100, 1_000), Err(RuleError::WrongExponent));
    }
    #[test]
    fn settles_yes_after_expiry_when_touched() {
        assert_eq!(settle(true, OUTCOME_OPEN, 1_000, 1_000, 600), Ok(OUTCOME_YES));
        assert_eq!(settle(true, OUTCOME_OPEN, 999, 1_000, 600), Err(RuleError::TooEarly));
    }
    #[test]
    fn settles_no_only_after_grace() {
        assert_eq!(settle(false, OUTCOME_OPEN, 1_599, 1_000, 600), Err(RuleError::TooEarly));
        assert_eq!(settle(false, OUTCOME_OPEN, 1_600, 1_000, 600), Ok(OUTCOME_NO));
    }
    #[test]
    fn settles_once() {
        assert_eq!(settle(true, OUTCOME_YES, 5_000, 1_000, 600), Err(RuleError::AlreadySettled));
        assert_eq!(settle(false, OUTCOME_NO, 5_000, 1_000, 600), Err(RuleError::AlreadySettled));
    }
    #[test]
    fn seals_in_order() {
        assert_eq!(check_seal(3, 3, &[1; 32], 10), Ok(()));
        assert!(check_seal(4, 3, &[1; 32], 10).is_err());
        assert!(check_seal(3, 3, &[0; 32], 10).is_err());
        assert!(check_seal(3, 3, &[1; 32], 0).is_err());
    }
}
