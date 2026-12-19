use std::process::Command;

#[test]
fn mixed_directory_reports_complete_and_truncated_feeds() {
    let output = Command::new(env!("CARGO_BIN_EXE_volgarden-sim"))
        .args(["tests/data", "--trend", "--seed-dew", "250.5"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output.stderr);
    let text = std::str::from_utf8(&output.stdout).unwrap();
    let (table, json) = text.split_once("```json\n").unwrap();
    let rows: Vec<serde_json::Value> =
        serde_json::from_str(json.trim_end_matches("```\n")).unwrap();
    assert_eq!(rows.len(), 18);
    assert!(table.contains("Worst sampled return %"));
    assert!(table.contains("All bells min / mean / max %"));
    assert!(table.contains("Seasons / unfinished"));
    let columns = table.lines().next().unwrap().matches('|').count();
    assert!(table
        .lines()
        .filter(|l| l.starts_with('|'))
        .all(|line| line.matches('|').count() == columns));
    assert_eq!(
        table.lines().filter(|l| l.starts_with('|')).count(),
        rows.len() + 2
    );
    for row in &rows {
        assert_eq!(row["seed_max_dew"], 250.5);
        assert_eq!(row["max_gap_seconds"], 60);
        assert_eq!(row["unfinished_seasons"], 0);
        if row["feed"] == "walk" {
            assert_eq!(row["seasons"], 1);
            assert_eq!(
                row["pool_by_season_pct"][0],
                serde_json::json!([
                    row["pool_all_bells_min_pct"],
                    row["pool_all_bells_mean_pct"],
                    row["pool_all_bells_max_pct"]
                ])
            );
            assert_eq!(row["storm_pct"], 100.0);
            assert!(row["bell_spread_max_ppm"].as_u64().unwrap() > 0);
        } else {
            assert_eq!(row["seasons"], 0);
            assert_eq!(row["segments"], 1);
        }
    }
    assert_eq!(rows.last().unwrap()["scenario"], "noise+trend");
}
