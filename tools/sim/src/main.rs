#![forbid(unsafe_code)]

mod input;
mod options;
mod players;
mod replay;
mod report;
#[cfg(test)]
mod tests;

use anyhow::{anyhow, Context, Result};
use clap::Parser;
use options::Options;
use rayon::prelude::*;
use std::io::{self, Write};

fn simulate(feeds: &[input::Feed], opts: &Options) -> Result<Vec<report::Row>> {
    let configs = opts.configurations()?;
    let scenarios = opts.scenarios();
    let mut jobs = Vec::new();
    for feed in feeds {
        for &config in &configs {
            for &scenario in &scenarios {
                jobs.push((feed, config, scenario));
            }
        }
    }

    // Indexed collection keeps the output order independent of scheduling.
    jobs.into_par_iter()
        .map(|(feed, config, scenario)| {
            let outcomes = replay::run(feed, config, scenario, opts)
                .map_err(|e| anyhow!("{} {config:?} {scenario:?}: {e:?}", feed.name))?;
            Ok(report::Row::new(feed, config, scenario, &outcomes, opts))
        })
        .collect()
}

fn main() -> Result<()> {
    let opts = Options::parse();
    let rows = simulate(&input::read(&opts.directory, opts.max_gap_seconds)?, &opts)?;
    let mut out = io::BufWriter::new(io::stdout().lock());
    if let Some(path) = &opts.json {
        if path.as_os_str() == "-" {
            serde_json::to_writer_pretty(&mut out, &rows)?;
            writeln!(out)?;
        } else {
            anyhow::ensure!(
                path.extension().is_none_or(|x| x != "csv"),
                "refusing to overwrite CSV"
            );
            std::fs::write(path, serde_json::to_vec_pretty(&rows)?)
                .with_context(|| format!("writing {}", path.display()))?;
            report::markdown(&mut out, &rows)?;
        }
    } else {
        report::markdown(&mut out, &rows)?;
        writeln!(out, "\n```json")?;
        serde_json::to_writer_pretty(&mut out, &rows)?;
        writeln!(out, "\n```")?;
    }
    out.flush()?;
    Ok(())
}
