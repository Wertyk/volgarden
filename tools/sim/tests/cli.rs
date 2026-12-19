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
    assert_eq!(
        table.lines().filter(|l| l.starts_with('|')).count(),
        rows.len() + 2
    );
    for row in &rows {
        assert_eq!(row["seed_max_dew"], 250.5);
        if row["feed"] == "walk" {
            assert_eq!(row["seasons"], 1);
            assert_eq!(row["storm_pct"], 100.0);
            assert!(row["bell_spread_max_ppm"].as_u64().unwrap() > 0);
        } else {
            assert_eq!(row["seasons"], 0);
            assert_eq!(row["segments"], 2);
        }
    }
    assert_eq!(rows.last().unwrap()["scenario"], "noise+trend");
}
