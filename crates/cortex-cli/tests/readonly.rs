use std::{fs, process::Command};

#[test]
fn read_only_matches_recall_and_preserves_exposures() {
    let root = std::env::temp_dir().join(format!("recall-test-{}", std::process::id()));
    fs::create_dir_all(root.join("domains/demo")).unwrap();
    for name in ["alpha", "beta"] {
        fs::write(
            root.join(format!("domains/demo/{name}.md")),
            format!("# energy {name}"),
        )
        .unwrap();
    }
    let run = |args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_cortex-md"))
            .args(args)
            .arg("--dir")
            .arg(&root)
            .output()
            .unwrap();
        assert!(out.status.success(), "{:?}", out.stderr);
        serde_json::from_slice::<serde_json::Value>(&out.stdout).unwrap()
    };
    run(&["sync", "--embed", "local"]);
    let mut args = vec![
        "recall",
        "energy",
        "--domain",
        "demo",
        "--json",
        "--embed",
        "local",
        "--max-tier",
        "l1",
    ];
    run(&args);
    args.push("--no-record-exposure");
    let normal = run(&args);
    let digest = || {
        let result = Command::new("python3")
            .arg("-I")
            .arg("-c")
            .arg(
                r#"
import sqlite3, hashlib, sys
db = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
rows = db.execute("select * from access_log order by id").fetchall()
assert rows
print(len(rows), hashlib.sha256(repr(rows).encode()).hexdigest())
"#,
            )
            .arg(root.join(".index/context.sqlite"))
            .output()
            .unwrap();
        assert!(result.status.success());
        result.stdout
    };
    let before = digest();
    args.push("--read-only");
    let ro = run(&args);
    assert_eq!(before, digest());
    assert_eq!(ro["stats"]["denied_sql"], 0);
    assert_eq!(ro["stats"]["vector_degraded"], false);
    assert_eq!(ro["stats"]["vector_timeout_ms"], 900);
    assert_eq!(ro["resolved_domain"], normal["resolved_domain"]);
    assert!(ro["items"].as_array().unwrap().len() > 1);
    assert_eq!(ro["context_text"], normal["context_text"]);
    fs::remove_dir_all(root).unwrap();
}
