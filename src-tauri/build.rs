fn main() {
    // The Rithmic venue needs the rithmic crate built with Rithmic's protos (see
    // crates/rithmic/README.md); without them the app builds without it.
    println!("cargo::rustc-check-cfg=cfg(has_rithmic)");
    if std::env::var("DEP_RITHMIC_PROTO_AVAILABLE").as_deref() == Ok("1") {
        println!("cargo::rustc-cfg=has_rithmic");
    }
    tauri_build::build()
}
