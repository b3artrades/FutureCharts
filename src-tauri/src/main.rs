// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `--mcp`: run as the bridge AI apps start (stdio), not as the app.
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--mcp") {
        use futurecharts_lib::mcp;
        let file = args.iter().position(|a| a == "--mcp-file").and_then(|i| args.get(i + 1)).map(std::path::PathBuf::from).or_else(|| mcp::data_dir().map(|d| mcp::endpoint_file(&d)));
        std::process::exit(mcp::bridge::run(file.unwrap_or_default()));
    }
    futurecharts_lib::run()
}
