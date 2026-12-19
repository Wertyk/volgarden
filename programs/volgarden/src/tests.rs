use super::*;

#[test]
fn fresh_stale_and_recovery() {
    let mut probe = Probe::default();
    let mut data = [0; 101];
    data[73..81].copy_from_slice(&123i64.to_le_bytes());
    data[93..101].copy_from_slice(&100i64.to_le_bytes());
    probe.observe(10, 105, &data).unwrap();
    assert_eq!((probe.last_price, probe.last_publish_time), (123, 100));
    data[73..81].copy_from_slice(&124i64.to_le_bytes());
    probe.observe(21, 106, &data).unwrap();
    assert_eq!((probe.last_price, probe.stale_ticks), (123, 1));
    data[93..101].copy_from_slice(&107i64.to_le_bytes());
    probe.observe(31, 107, &data).unwrap();
    assert_eq!(
        (probe.ticks, probe.price_changes, probe.max_slot_gap),
        (3, 1, 11)
    );
    assert_eq!((probe.first_tick_slot, probe.last_tick_slot), (10, 31));
    assert_eq!((probe.first_tick_time, probe.last_tick_time), (105, 107));
}

#[test]
fn invalid_or_future_prices_do_not_stop_the_crank() {
    let mut probe = Probe::default();
    let mut data = [0; 101];
    probe.observe(1, 0, &data).unwrap();
    data[73..81].copy_from_slice(&(-1i64).to_le_bytes());
    probe.observe(2, 0, &data).unwrap();
    data[73..81].copy_from_slice(&1i64.to_le_bytes());
    probe.observe(3, -1, &data).unwrap();
    probe.observe(4, 0, &data[..100]).unwrap();
    assert_eq!(
        (probe.ticks, probe.stale_ticks, probe.last_price),
        (4, 4, 0)
    );
}
