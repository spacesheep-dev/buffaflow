//! PROJ-73, as the TypeScript core has it since cc8bf01: a number counts as the characters JSON writes for it, and
//! jsonOver's upper bound is 6 bytes a character. The expected values are the TS core's own (packages/core/src/util.ts).
use buffaflow_core::util::{json_over, rough_chars};
use buffaflow_core::json::{json, Value};

#[test]
fn a_number_counts_as_its_json() {
    for (v, chars) in [(json!(0), 1), (json!(-12), 3), (json!(1234.5), 6), (json!(1796717133492u64), 13), (json!(1e21), 5), (json!(1e-7), 4), (json!(-0.000001234), 12), (json!(0.1 + 0.2), 19)] {
        assert_eq!(rough_chars(&v, 1 << 20), chars, "{v}");
    }
    // 1,000 numbers of 17 characters: 18,001 bytes of JSON, which counted as 2,001 and stayed inline.
    let list = Value::Array(vec![json!(0.123456789012345); 1000]);
    assert!(json_over(&list, 16 * 1024));
    assert!(!json_over(&Value::Array(vec![json!(0.123456789012345); 900]), 16 * 1024));
}

#[test]
fn a_control_character_is_six_bytes() {
    // 3,000 of them are 18,002 bytes of JSON, and 3 × 3,002 characters is under 16 KiB.
    assert!(json_over(&json!("\u{1}".repeat(3000)), 16 * 1024));
    assert!(!json_over(&json!("\u{1}".repeat(2700)), 16 * 1024));
    assert!(!json_over(&json!("a".repeat(16 * 1024 - 2)), 16 * 1024));
    assert!(json_over(&json!("a".repeat(16 * 1024 - 1)), 16 * 1024));
}
