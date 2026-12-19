use anyhow::{ensure, Context, Result};
use std::{collections::BTreeMap, fs, path::Path};
use volgarden_domain::MAX_PRICE_AGE;

const TICK_MS: u64 = 100;
pub const HZ: u64 = 1000 / TICK_MS;

pub struct Feed {
    pub name: String,
    pub segments: Vec<Segment>,
}

pub struct Segment {
    pub first_tick: u64,
    /// One entry per crank. Non-positive values go through the domain's stale path.
    pub prices: Vec<i64>,
}

struct Update {
    ms: u64,
    price: i64,
    published: i64,
}

pub fn read(dir: &Path) -> Result<Vec<Feed>> {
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
            let segments = updates
                .chunk_by(|a, b| b.ms - a.ms <= 10_000)
                .map(crank)
                .collect();
            Feed { name, segments }
        })
        .collect())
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
            if now >= update.published && now.abs_diff(update.published) <= MAX_PRICE_AGE {
                update.price.max(0)
            } else {
                0
            }
        })
        .collect();
    Segment { first_tick, prices }
}
