use anyhow::{ensure, Context, Result};
use std::{collections::BTreeMap, fs, path::Path};
use volgarden_domain::is_fresh;

const TICK_MS: u64 = 100;
pub const HZ: u64 = 1000 / TICK_MS;

pub struct Feed {
    pub name: String,
    pub segments: Vec<Segment>,
}

#[derive(Clone, Copy)]
pub struct Tick {
    pub price: i64,
    pub published: i64,
}

pub struct Segment {
    pub first_tick: u64,
    /// One entry per crank. Non-positive values go through the domain's stale path.
    pub prices: Vec<Tick>,
}

struct Update {
    ms: u64,
    price: i64,
    published: i64,
}

pub fn read(dir: &Path, max_gap_seconds: u32) -> Result<Vec<Feed>> {
    let mut files = fs::read_dir(dir)
        .with_context(|| format!("reading {}", dir.display()))?
        .map(|entry| entry.map(|e| e.path()))
        .collect::<Result<Vec<_>, _>>()?;
    files.retain(|p| p.extension().is_some_and(|ext| ext == "csv") && p.is_file());
    files.sort();
    let mut feeds = BTreeMap::new();
    for file in files {
        read_file(&file, &mut feeds).with_context(|| format!("reading {}", file.display()))?;
    }
    ensure!(!feeds.is_empty(), "no CSV updates in {}", dir.display());

    // Stable ordering also resolves ties across rotated files by filename and row.
    Ok(feeds
        .into_iter()
        .map(|(name, mut updates)| {
            updates.sort_by_key(|u| u.ms);
            let segments = split(&updates, max_gap_seconds);
            Feed { name, segments }
        })
        .collect())
}

fn split(updates: &[Update], max_gap_seconds: u32) -> Vec<Segment> {
    updates
        .chunk_by(|a, b| b.ms - a.ms <= u64::from(max_gap_seconds) * 1000)
        .map(crank)
        .collect()
}

fn read_file(path: &Path, feeds: &mut BTreeMap<String, Vec<Update>>) -> Result<()> {
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .from_path(path)?;
    let mut row = csv::StringRecord::new();
    while reader.read_record(&mut row)? {
        ensure!(
            row.len() == 5,
            "expected five columns at {:?}",
            row.position()
        );
        let (ms, feed, _slot, price, published): (u64, &str, u64, i64, i64) =
            row.deserialize(None)?;
        ensure!(!feed.is_empty(), "empty feed at {:?}", row.position());
        let update = Update {
            ms,
            price,
            published,
        };
        if let Some(updates) = feeds.get_mut(feed) {
            updates.push(update);
        } else {
            feeds.insert(feed.to_owned(), vec![update]);
        }
    }
    Ok(())
}

fn crank(updates: &[Update]) -> Segment {
    let first_tick = updates[0].ms.div_ceil(TICK_MS);
    let last_tick = updates.last().unwrap().ms / TICK_MS;
    let mut latest = 0;
    let prices = (first_tick..=last_tick)
        .map(|tick| {
            while latest + 1 < updates.len() && updates[latest + 1].ms <= tick * TICK_MS {
                latest += 1;
            }
            let update = &updates[latest];
            let now = (tick / HZ) as i64;
            Tick {
                price: if is_fresh(now, update.published) {
                    update.price.max(0)
                } else {
                    0
                },
                published: update.published,
            }
        })
        .collect();
    Segment { first_tick, prices }
}

#[test]
fn recording_gaps_and_future_publications() {
    use clap::Parser;
    let updates: Vec<_> = [
        (0, 2),
        (100, 3),
        (60_100, 60),
        (120_101, 120),
        (120_200, 120),
    ]
    .into_iter()
    .map(|(ms, published)| Update {
        ms,
        price: 42,
        published,
    })
    .collect();
    let opts = crate::Options::try_parse_from(["sim", ".", "--max-gap-seconds", "60"]).unwrap();
    let tapes = split(&updates, opts.max_gap_seconds);
    assert_eq!(tapes.len(), 2);
    assert_eq!(tapes[1].first_tick, 1202);
    assert_eq!(split(&updates, 59).len(), 3);
    let first = &tapes[0];
    assert_eq!(first.prices[0].price, 42);
    assert_eq!(first.prices[1].price, 0);
    assert_eq!(first.prices[90].price, 0);
    assert_eq!(first.prices[601].price, 42);
    assert_eq!(first.prices[0].published, 2);
}

#[test]
fn a_minute_without_updates_can_void_an_open_season() {
    use crate::{players::Scenario, replay, Options};
    use clap::Parser;
    use volgarden_domain::Config;
    let updates: Vec<_> = (0..=420)
        .filter(|s| *s <= 320 || *s >= 380)
        .map(|s| Update {
            ms: s * 1000,
            price: 42,
            published: s as i64,
        })
        .collect();
    let opts = Options::parse_from(["sim", "."]);
    let run = |limit| {
        replay::run(
            &Feed {
                name: "gap".into(),
                segments: split(&updates, limit),
            },
            Config::default(),
            Scenario::Noise,
            &opts,
        )
        .unwrap()
    };
    let continuous = run(opts.max_gap_seconds);
    assert_eq!(continuous.seasons.len(), 1);
    assert!(continuous.seasons[0].void);
    assert_eq!(
        continuous.seasons[0].pool_by_bell,
        [continuous.seasons[0].pool; 30]
    );
    assert_eq!(continuous.unfinished_seasons, 0);
    let reset = run(59);
    assert_eq!(reset.unfinished_seasons, 1);
    assert!(reset.seasons.is_empty());
}
